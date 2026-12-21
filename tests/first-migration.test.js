import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState, newNote, newPaper, newEvent, newReview } from '../src/state/schema.js';
import { KEY_V2, PENDING, store } from '../src/state/store.js';

// Replay the store lifecycle without browser timers. Browser regressions additionally
// exercise IndexedDB, the file uploads, automatic retries and a real serve.py.
function library(name = 'mine') {
  const state = emptyState();
  state.papers.push(newPaper({ id: 'p', title: name, hasPdf: true }));
  state.events.push(newEvent({ id: 'e', paperId: 'p', response: name }));
  state.notes.push(newNote({ id: 'n', paperId: 'p', text: name }));
  state.reviews.p = newReview('p');
  state.reviews.p.human.summary = name;
  return state;
}

function browser(state) {
  const map = new Map([[KEY_V2, JSON.stringify(state)]]);
  globalThis.localStorage = {
    get length() { return map.size; },
    key: i => [...map.keys()][i],
    getItem: k => map.get(k) ?? null,
    setItem: (k,v) => map.set(k, v),
    removeItem: k => map.delete(k),
  };
  return map;
}

function directory(t) {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; delete globalThis.localStorage; });
  const server = { state: null, available: true, fail: null, onPut: null, count: 0 };
  globalThis.fetch = async (url, options) => {
    if (url === '/api/storage/status') {
      return Response.json({ ok: true, mode: 'dropbox-local' }, { status: server.available ? 200 : 404 });
    }
    assert.equal(url, '/api/storage/state');
    const tag = () => '"' + server.count + '"';
    if (options.method !== 'PUT') {
      return Response.json(server.state || { empty: true }, { headers: { ETag: tag() } });
    }
    const fail = server.fail;
    server.fail = null;
    if (fail === 503) return Response.json({}, { status: 503 });
    await server.onPut?.();
    if (server.state ? options.headers['If-Match'] !== tag() : options.headers['If-None-Match'] !== '*') {
      return Response.json({}, { status: 412 });
    }
    server.state = JSON.parse(options.body);
    server.count++;
    if (fail === 'lost') throw new TypeError('synthetic lost acknowledgement');
    return Response.json({}, { headers: { ETag: tag() } });
  };
  return server;
}

async function edit(text = 'highlight') {
  store.state.notes.push(newNote({ id: text, paperId: 'p', text }));
  store.state.settings.theme = 'dark';
  store.save();
  await store.flush();
}

function verify(server, extra = ['highlight']) {
  assert.equal(store.lastSaveError, null);
  for (const state of [server.state, store.state]) {
    assert.deepEqual(state.papers.map(x => x.id), ['p']);
    assert.deepEqual(state.notes.map(x => x.text).sort(), ['mine', ...extra].sort());
    assert.ok(state.notes.every(x => x.paperId === 'p'));
    assert.equal(state.settings.theme, 'dark');
  }
}

for (const fault of [503, 'lost']) {
  for (const reload of [false, true]) {
    test('N1 first PUT ' + fault + ', edit then ' + (reload ? 'reload' : 'retry'), async t => {
      const server = directory(t);
      const storage = browser(library());
      server.fail = fault;
      await store.init();
      assert.equal(store.syncStatus, 'error');
      assert.equal(!!server.state, fault === 'lost');
      await edit();
      if (reload) await store.init();
      else await store.resume();
      verify(server);
      assert.ok(![...storage.keys()].some(k => k.startsWith(PENDING)));
      await store.init();
      verify(server);
    });
  }
}

test('N1 lost response, reload before editing', async t => {
  const server = directory(t);
  browser(library());
  server.fail = 'lost';
  await store.init();
  assert.equal(store.syncStatus, 'error');
  await store.init();
  await edit();
  verify(server);
});

test('N1 interrupted answer changes on static startup without changing the library', async t => {
  const server = directory(t);
  browser(library());
  server.available = false;
  await store.init();
  store.state.events[0].status = 'streaming';
  store.save();
  await store.flush();
  await store.init();
  assert.equal(store.state.events[0].status, 'error');
  await edit();
  server.available = true;
  await store.init();
  verify(server);
  assert.deepEqual(server.state.events.map(e => e.status), ['error']);
});

test('N1 edit while first publish is outstanding', async t => {
  const server = directory(t);
  browser(library());
  server.available = false;
  await store.init();
  store.save();
  await store.flush();
  server.onPut = async () => { server.onPut = null; await edit(); };
  server.available = true;
  await store.resume();
  verify(server);
});

test('N1 earlier versions left several full snapshots for the same browser', async t => {
  const server = directory(t);
  const state = library();
  const storage = browser(state);
  for (let i = 0; i < 3; i++) {
    const writer = 'old-tab-' + i;
    state.notes.push(newNote({ id: 'n' + i, paperId: 'p', text: String(i) }));
    state.settings.theme = 'dark';
    storage.set(PENDING + writer, JSON.stringify({ writer, seq: 1, at: i, legacy: true,
      staticFiles: i === 0, state, base: emptyState() }));
    storage.set(KEY_V2, JSON.stringify(state));
  }
  await store.init();
  verify(server, ['0','1','2']);
  assert.equal(server.count, 1);
});

test('S2 independent ID collision, lost response and later edit stay on the incoming copy', async t => {
  const server = directory(t);
  browser(library('theirs'));
  await store.init();
  const state = library('mine');
  state.papers.push(newPaper({ id: 'distinct', title: 'distinct' }));
  browser(state);
  server.fail = 'lost';
  await store.init();
  assert.equal(store.syncStatus, 'error');
  const incoming = server.state.papers.find(x => x.title === 'mine').id;
  assert.notEqual(incoming, 'p');
  await edit();
  await store.init();
  assert.equal(server.state.papers.length, 3);
  assert.deepEqual(server.state.notes.filter(n => n.paperId === 'p').map(n => n.text), ['theirs']);
  assert.deepEqual(server.state.notes.filter(n => n.paperId === incoming).map(n => n.text).sort(), ['highlight','mine']);
  assert.equal(server.state.reviews[incoming].human.summary, 'mine');
  assert.equal(server.state.reviews.p.human.summary, 'theirs');
  assert.equal(server.state.events.find(e => e.response === 'mine').paperId, incoming);
});

test('S2 an already migrated stale snapshot cannot bring back a deleted paper', async t => {
  const server = directory(t);
  const state = library();
  browser(state);
  await store.init();
  await store.commit(s => { s.papers = []; s.notes = []; s.events = []; s.reviews = {}; });
  browser(state);
  await store.init();
  assert.equal(server.state.papers.length, 0);
});

test('N1 an edit after a second lost response advances the same migration', async t => {
  const server = directory(t);
  browser(library());
  server.fail = 'lost';
  await store.init();
  await edit('one');
  server.fail = 'lost';
  await store.resume();
  assert.equal(store.syncStatus, 'error');
  assert.equal(server.state.notes.length, 2);
  await edit('two');
  await store.init();
  verify(server, ['one', 'two']);
  assert.deepEqual(Object.values(server.state.syncApplied), [3]);
});

test('N1 first PUT loses its precondition to an independent library during upload', async t => {
  const server = directory(t);
  browser(library());
  server.onPut = async () => {
    server.onPut = null;
    server.state = library('theirs');
    server.count++;
    await edit();
  };
  await store.init();
  assert.equal(store.syncStatus, 'synced');
  assert.equal(server.state.papers.length, 2);
  const incoming = server.state.papers.find(p => p.title === 'mine').id;
  assert.notEqual(incoming, 'p');
  assert.deepEqual(server.state.notes.filter(n => n.paperId === incoming).map(n => n.text).sort(), ['highlight','mine']);
  assert.deepEqual(server.state.notes.filter(n => n.paperId === 'p').map(n => n.text), ['theirs']);
});

async function newTab() {
  const { store: tab } = await import('../src/state/store.js?tab=' + Math.random());
  await tab.init();
  return tab;
}

async function highlight(tab, id) {
  tab.state.notes.push(newNote({ id, paperId: 'p', text: id }));
  tab.save();
  await tab.flush();
}

for (const scenario of ['idle', 'new-tab', '503-one', '503-both', 'late']) {
  test('N1 multi-tab first connection ' + scenario, async t => {
    const server = directory(t);
    browser(library());
    server.available = false;
    const seed = await newTab();
    seed.save();
    await seed.flush();
    const a = await newTab();
    if (scenario === 'new-tab') server.available = true;
    const b = await newTab();
    server.available = true;
    const expected = ['mine'];
    if (scenario.startsWith('503')) {
      for (const tab of [a,b]) {
        server.fail = 503;
        await tab.resume();
        assert.equal(tab.syncStatus, 'error');
      }
      await highlight(a, 'a');
      expected.push('a');
      if (scenario === '503-both') {
        await highlight(b, 'b');
        expected.push('b');
      }
    }
    await a.resume();
    if (scenario === 'late') {
      await highlight(b, 'late');
      expected.push('late');
    }
    if (scenario !== 'new-tab') await b.resume();
    assert.deepEqual(server.state.papers.map(p => p.id), ['p']);
    assert.deepEqual(server.state.notes.map(n => n.text).sort(), expected.sort());
    assert.notEqual(a._writer, b._writer);
    if (expected.length === 1) assert.equal(server.count, 1);
  });
}
