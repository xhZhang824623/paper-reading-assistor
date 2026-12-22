import { backupNotes, stagedNotes, stageChanges, acknowledgeNotes } from '../src/state/legacy-observer.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { consumeLegacy, restorableNotes, observeNotes } from '../src/state/legacy-inbox.js';
import { legacyFraction } from '../src/domain/legacy-position.js';
import { emptyState, newNote, newPaper } from '../src/state/schema.js';

function fixture() {
  const state = emptyState();
  state.papers = [newPaper({id: 'doc'})];
  state.notes.push(newNote({id: 'base', paperId: 'doc', text:'original'}));
  state.settings.ai.providers.openai.apiKey = 'fixture-only';
  const { cursor } = consumeLegacy(state, state);
  return { cursor, legacy: structuredClone(state), current: state };
}

test('v3 observations exclude provider settings and transient reading changes', () => {
  const { current, legacy, cursor } = fixture();
  assert(!JSON.stringify(cursor).includes('fixture-only'));
  legacy.papers[0].readerPos = { page: 8 };
  legacy.papers[0].lastOpenedAt = 'later';
  const { state } = consumeLegacy(current, legacy, cursor);
  assert.deepEqual(state, current);
});

test('independent additions survive either side, repeats do not duplicate', () => {
  const { current, legacy, cursor } = fixture();
  legacy.notes.push(newNote({id:'late',paperId:'doc'}));
  current.notes.push(newNote({id:'other',paperId:'doc'}));
  const a = consumeLegacy(current, legacy, cursor);
  assert.deepEqual(a.state.notes.map(n=>n.id), ['base','other','late']);
  assert.deepEqual(consumeLegacy(a.state, legacy, a.cursor),a);
});

test('a one-sided v3 note edit advances once', () => {
  const { current, legacy, cursor } = fixture();
  legacy.notes[0].text = 'updated';
  const a = consumeLegacy(current, legacy, cursor);
  assert.equal(a.state.notes[0].text, 'updated');
  a.state.notes[0].text = 'v4 edit';
  assert.deepEqual(consumeLegacy(a.state, legacy, a.cursor),a);
});

for (const scenario of ['edit','v4-delete','v3-delete']) {
  test(scenario + ' preserves all conflicting values and recovery is idempotent', () => {
    const { current, legacy, cursor } = fixture();
    if (scenario === 'v4-delete') current.notes = [];
    else current.notes[0].text = 'live';
    if (scenario === 'v3-delete') legacy.notes = [];
    else legacy.notes[0].text = 'late';
    const a = consumeLegacy(current,legacy,cursor);
    assert.deepEqual(a.state.notes,current.notes);
    const [c] = restorableNotes(a.state);
    assert.equal(c.before.text,'original');
    assert.deepEqual(c.current,current.notes[0] ?? null);
    assert.deepEqual(c.oldPage,legacy.notes[0] ?? null);
    assert.deepEqual(consumeLegacy(a.state,legacy,a.cursor),a);
    c.restoredId = 'recovered';
    assert.deepEqual(restorableNotes(a.state),[]);
  });
}

test('stale v3 records cannot resurrect deleted rows or orphan children', () => {
  const { current, legacy, cursor } = fixture();
  current.notes = [];
  const a = consumeLegacy(current,legacy,cursor);
  assert.deepEqual(a.state.notes,[]);
  const b = consumeLegacy(a.state,{...legacy,notes:[]},a.cursor);
  const c = consumeLegacy(b.state,legacy,b.cursor);
  assert.deepEqual(c.state.notes,[]);
  assert.equal(restorableNotes(c.state).length,0); // stale original is not a newly edited alternative
  current.papers = [];
  legacy.notes.push(newNote({id:'late',paperId:'doc'}));
  const d = consumeLegacy(current,legacy,cursor);
  assert.deepEqual(d.state.notes,[]);
  assert.equal(restorableNotes(d.state).length,0);
  assert.equal(d.state.syncConflicts.at(-1).oldPage.id,'late');
});

test('v4 fraction takes precedence over old pixel layout, implausible geometry falls back to page', () => {
  const pages = [{width:500,height:900},{width:500,height:850}];
  const view = {width:1280,height:824};
  const pos = {page:2,zoom:1,scrollTop:1043};
  assert.equal(legacyFraction(pos,pages,{},view),.5);
  assert.equal(legacyFraction({...pos,fraction:.125},pages,{},view),.125);
  assert.equal(legacyFraction({...pos,scrollTop:9000},pages,{},view),undefined);
  assert.equal(legacyFraction({page:1,scrollTop:0},pages,{},view),undefined);
});

test('a missing row gives no evidence of deletion by a legacy writer', () => {
  const { current, legacy, cursor } = fixture();
  const absent = consumeLegacy(current, {...legacy, notes:[]}, cursor);
  assert.deepEqual(absent.state.notes, current.notes);
  assert.deepEqual(consumeLegacy(absent.state,legacy,absent.cursor).state.notes,current.notes);
});

test('an old snapshot cannot revert an accepted edit or a later v4 edit', () => {
  const { current, legacy, cursor } = fixture();
  const changed = {...legacy.notes[0],text:'A'};
  const a = observeNotes(current,cursor,[changed]);
  const b = observeNotes(a.state,a.cursor,legacy.notes);
  assert.equal(b.state.notes[0].text,'A');
  b.state.notes[0].text='v4';
  assert.deepEqual(observeNotes(b.state,b.cursor,[changed]),b);
});

test('typed bounded journal stages both versions without key fields and drains after acknowledgement', () => {
  const { current, legacy } = fixture();
  const rows = new Map();
  const ls = {get length(){return rows.size;}, key:n=>[...rows.keys()][n],
    getItem:k=>rows.get(k), setItem:(k,v)=>rows.set(k,v), removeItem:k=>rows.delete(k)};
  legacy.notes[0].text='B';
  legacy.notes[0].anchor={kind:'pdf',page:1,apiKey:'fixture-only',rects:[]};
  for (let i=0;i<3;i++) stageChanges(ls,JSON.stringify(current),JSON.stringify(legacy));
  const batch=stagedNotes(ls);
  assert.deepEqual(batch.map(e=>e.row.text),['original','B']);
  assert.equal(JSON.stringify(batch).includes('fixture-only'),false);
  acknowledgeNotes(ls,batch);
  assert.equal(ls.length,0);
  const notes = Array.from({length:257},(_,i)=>newNote({id:'id'+i,paperId:'doc'}));
  assert.throws(()=>stageChanges(ls,null,JSON.stringify({notes})),/暂存已满/);
  assert.equal(ls.length,256);
});

test('backup notes are matched against the original paper and reject a wrong hash', () => {
  const { current, legacy, cursor }=fixture();
  current.papers[0].hash='test-hash';
  legacy.pdfFilesIncluded=false;
  assert.throws(()=>backupNotes(legacy,current),/匹配/);
  legacy.papers[0].hash='test-hash';
  legacy.notes[0].text='backed up version';
  const a=observeNotes(current,cursor,backupNotes(legacy,current),'backup');
  assert.equal(a.state.notes[0].text,'original');
  assert.equal(restorableNotes(a.state)[0].oldPage.text,'backed up version');
});

test('deletion after an old-page edit survives normalization and reconciliation', async () => {
  const {normalize} = await import('../src/state/schema.js');
  const {reconcile} = await import('../src/state/reconcile.js');
  const {current,legacy,cursor} = fixture();
  legacy.notes[0].text = 'retained edit';
  legacy.pdfFilesIncluded = false;
  const incoming = backupNotes(legacy,current);
  const live = observeNotes(current,cursor,incoming).state;
  const base = normalize(structuredClone(live));
  const saved = reconcile(base,{...base,notes:[]},live);
  assert.deepEqual(saved.notes,[]);
});
