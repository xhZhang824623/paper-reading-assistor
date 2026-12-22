import test from 'node:test';
import assert from 'node:assert/strict';
import { consumeLegacy, restorableNotes } from '../src/state/legacy-inbox.js';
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
  assert.equal(restorableNotes(c.state).length,1);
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

test('an unchanged note removed on v3 remains recoverable but is not re-added by stale v3', () => {
  const { current, legacy, cursor } = fixture();
  const deleted = consumeLegacy(current, {...legacy, notes:[]}, cursor);
  assert.deepEqual(deleted.state.notes, []);
  assert.equal(restorableNotes(deleted.state)[0].before.text,'original');
  const stale = consumeLegacy(deleted.state,legacy,deleted.cursor);
  assert.deepEqual(stale.state.notes, []);
});
