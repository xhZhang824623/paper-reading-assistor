import test from 'node:test';
import assert from 'node:assert/strict';
import { consumeLegacy, observeNotes, restoreVariant, restorableNotes, recoverySummary } from '../src/state/legacy-inbox.js';
import { emptyState, newPaper, newNote, newKnowledge, newReview } from '../src/state/schema.js';
import { paperScope } from '../src/ui/paper-edit.js';

function sample() {
  const s = emptyState();
  s.papers = [newPaper({id:'p'})];
  s.notes = [newNote({id:'n',paperId:'p',text:'original'})];
  s.knowledge = [newKnowledge({id:'k',paperId:'p',meaning:'initial'})];
  s.reviews.p = newReview('p');
  s.reviews.p.human.summary = 'initial';
  return s;
}
function edit(source, text) {
  const s = structuredClone(source);
  s.knowledge[0].meaning = s.reviews.p.human.summary = text;
  return s;
}
for (const mode of ['stale', 'edit', 'missing', 'clear']) {
  test('old reviews and knowledge survive ' + mode, () => {
    const s = sample(), cursor = consumeLegacy(s,s).cursor;
    const first = consumeLegacy(s,edit(s,'first'),cursor);
    const other = edit(s,mode === 'stale' ? 'initial' : mode === 'clear' ? '' : 'alternative');
    if (mode === 'missing') { other.knowledge = []; other.reviews = {}; }
    other.settings.theme = 'warm';
    const second = consumeLegacy(first.state,other,first.cursor);
    assert.equal(second.state.knowledge[0].meaning,'first');
    assert.equal(second.state.reviews.p.human.summary,'first');
    if (mode !== 'stale') {
      assert.deepEqual(second.state.syncConflicts.map(x => x.path),['knowledge.k','reviews.p']);
      if (mode === 'edit') assert.equal(second.state.syncConflicts[1].oldPage.human.summary,'alternative');
    }
    assert.deepEqual(consumeLegacy(second.state,other,second.cursor),second);
  });
}
test('empty legacy fields require review even for an otherwise unchanged library', () => {
  const s = sample();
  const a = consumeLegacy(s,edit(s,''),consumeLegacy(s,s).cursor);
  assert.equal(a.state.syncConflicts.length,2);
  assert.equal(a.state.reviews.p.human.summary,'initial');
});
for (const mode of ['deleted','edited']) {
  test('manual original after ' + mode + ' requires one explicit recovery', () => {
    const s = sample(), before = structuredClone(s);
    if (mode === 'deleted') before.notes = [];
    else before.notes[0].text = 'recent';
    const cursor = consumeLegacy(s,s).cursor;
    const auto = observeNotes(before,cursor,s.notes);
    assert.deepEqual(auto.state.notes,before.notes);
    const {state} = observeNotes(before,cursor,s.notes,'backup');
    assert.deepEqual(recoverySummary(before,state,s.notes),{added:0,variants:1,unchanged:0});
    const [selection] = structuredClone(restorableNotes(state));
    assert.equal(restoreVariant(state,selection,'x'),true);
    assert.equal(restoreVariant(state,selection,'y'),false);
    assert.equal(state.syncConflicts[0].restoredId,'x');
    assert.equal(state.notes.filter(n => n.text==='original').length,1);
    assert.equal(restorableNotes(observeNotes(state,cursor,s.notes,'backup').state).length,0);
  });
}
test('deletion compares content even with equal child counts and ignores unrelated preferences', () => {
  const s = sample(), fingerprint = paperScope(s,'p');
  for (const change of [a => a.notes[0].text='edit',a => a.reviews.p.human.gaps='gap',
    a => a.knowledge[0].meaning='edit',a => a.papers[0].readerPos.page=2,
    a => a.sessions.push({paperId:'p'}),a => a.events.push({paperId:'p'})]) {
    const next = structuredClone(s);
    change(next);
    assert.notEqual(paperScope(next,'p'),fingerprint);
  }
  s.settings.theme='warm';
  assert.equal(paperScope(s,'p'),fingerprint);
});
