import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { dbMigrateLocalFilesToServer } from '../src/state/db.js';

// Only the IndexedDB reads and HTTP endpoint are simulated. Exercise the real
// file selection, serialization, version checks and retry logic.
function files(t) {
  const local = new Map([['pdf', new Blob(['paper'])]]);
  const remote = new Map();
  const journal = new Map();
  const writes = [];
  globalThis.indexedDB = {
    open() {
      const result = {
        close() {},
        transaction(name) {
          const tx = { objectStore: () => ({
            get: key => ({ result: name === 'app_state' ? journal.get(key) : local.get(name) }),
            put: (value, key) => { journal.set(key, value); },
          }) };
          queueMicrotask(() => tx.oncomplete());
          return tx;
        },
      };
      const request = { result };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
  const fetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = fetch; delete globalThis.indexedDB; });
  globalThis.fetch = async (url, options) => {
    const name = url.split('/').at(-2);
    const prior = remote.get(name);
    if (options.method !== 'PUT') return new Response(prior, {status: prior ? 200 : 404});
    const tag = prior && '"' + createHash('sha256').update(prior).digest('hex') + '"';
    if (prior && options.headers['If-Match'] !== tag) return new Response(null, {status: 412});
    remote.set(name, typeof options.body === 'string' ? options.body : await options.body.text());
    writes.push(name);
    return new Response('{}');
  };
  return {local,remote,writes};
}

for (const scenario of ['503', 'lost-new', 'lost-continued', 'foreign-update']) {
  test('N1 independently versioned migration files ' + scenario, async t => {
    const { local, remote, writes } = files(t);
    const state = {papers:[{id:'p',hasPdf:true}],events:[{id:'e'}]};
    const versions = { writer:'migration-browser', papers:[], events:[] };
    if (scenario !== 'lost-new') local.set('translations', {map:{a:'old'}});
    await dbMigrateLocalFilesToServer(state, {}, versions);
    if (scenario.startsWith('lost')) Object.assign(versions, state);
    local.set('translations', {map:{a:'old',b:'new'}});
    local.set('texts', {pages:['text']});
    local.set('thumbs', new Blob(['thumb']));
    if (scenario === 'foreign-update') {
      remote.set('translations','external');
      await assert.rejects(dbMigrateLocalFilesToServer(state, {}, versions));
      assert.equal(remote.get('translations'), 'external');
      return;
    }
    await dbMigrateLocalFilesToServer(state, {}, versions);
    await dbMigrateLocalFilesToServer(state, {}, versions);
    assert.deepEqual(JSON.parse(remote.get('translations')),local.get('translations'));
    assert.equal(remote.get('thumbs'),'thumb');
    assert.deepEqual(JSON.parse(remote.get('texts')),local.get('texts'));
    assert.equal(writes.filter(x => x==='pdf').length,1);
    assert.equal(writes.filter(x => x==='translations').length,scenario==='lost-new'?1:2);
  });
}

test('N1 file PUT response lost before another translation batch', async t => {
  const {local,remote} = files(t);
  const state = {papers:[{id:'p',hasPdf:true}],events:[]};
  const versions = {writer:'migration-browser',papers:[],events:[]};
  local.set('translations', {map:{a:'one'}});
  const send = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const result = await send(url, options);
    if (url.includes('/translations/')) throw new TypeError('lost file response');
    return result;
  };
  await assert.rejects(dbMigrateLocalFilesToServer(state, {}, versions), /lost file response/);
  globalThis.fetch = send;
  local.set('translations', {map:{a:'one',b:'two'}});
  await dbMigrateLocalFilesToServer(state, {}, versions);
  assert.deepEqual(JSON.parse(remote.get('translations')),local.get('translations'));
});

for (const changed of [true,false]) {
  test('N3 confirmed library with external translation change, local edit ' + changed, async t => {
    const {local,remote} = files(t);
    const state = {papers:[{id:'p',hasPdf:true}],events:[]};
    const migration = {writer:'local'};
    local.set('translations',{map:{a:'first'}});
    await dbMigrateLocalFilesToServer(state,{},migration);
    remote.set('translations',JSON.stringify({map:{a:'external'}}));
    if (changed) local.set('translations',{map:{a:'mine'}});
    migration.confirmed = true;
    const result = await dbMigrateLocalFilesToServer(state,{},migration);
    assert.equal(result.conflicts?.length || 0,Number(changed));
    assert.equal(JSON.parse(remote.get('translations')).map.a,'external');
    const retry = await dbMigrateLocalFilesToServer(state,{},migration);
    assert.equal(retry.conflicts?.length || 0,0);
  });
}
