import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState, newPaper, newReview, newNote } from '../src/state/schema.js';
import { reconcile } from '../src/state/reconcile.js';
import { mergeImport, rememberRecords } from '../src/domain/export.js';

function fixture() {
  const state = emptyState();
  state.papers = [newPaper({id:'p', hash:'original', hasPdf:true})];
  state.reviews.p = newReview('p');
  state.reviews.p.human.summary = 'saved';
  state.notes = [newNote({paperId:'p', id:'n', text:'anchor'})];
  return state;
}

test('review comparison stays at the text the editor saw across a graph refresh', () => {
  const base = fixture(), changed = structuredClone(base);
  changed.reviews.p.human.summary = 'typed';
  const merged = reconcile(base, changed, base, {paperId:'p', before:{summary:'shown'}});
  assert.equal(merged.reviews.p.human.summary, 'typed');
  assert.equal(merged.syncConflicts.length, 1);
  assert.equal(merged.syncConflicts[0].local, 'typed');
  assert.equal(merged.syncConflicts[0].directory, 'saved');
  assert.equal(base.reviews.p.human.summary, 'saved');
});

test('first simultaneous drafts merge distinct fields without blanking the other writer', () => {
  const base = fixture(), a = fixture(), b = fixture();
  delete base.reviews.p;
  a.reviews.p.human = {summary:'', takeaways:'gain', gaps:''};
  a.reviews.p.draftAt = 'later';
  b.reviews.p.draftAt = 'earlier';
  const out = reconcile(base,a,b,{paperId:'p', before:{takeaways:''}});
  assert.deepEqual(out.reviews.p.human,{summary:'saved',takeaways:'gain',gaps:''});
  assert.equal(out.syncConflicts?.length || 0, 0);
});

test('restoring latest backup retains live attachments and cannot forge a new one', () => {
  const live = fixture(), incoming = fixture();
  incoming.papers.push(newPaper({id:'q',hash:'other',hasPdf:true}));
  const out = mergeImport(live,incoming,rememberRecords(emptyState()));
  assert.deepEqual(out.state.papers.map(p=>p.hasPdf), [true,false]);
  assert.equal(out.added.papers,1);
  assert.equal(out.added.notes,0);
});

test('reject backup for another file at the same id and a duplicate paper id', () => {
  const live = fixture(), incoming = fixture();
  incoming.papers[0].hash = 'different';
  assert.throws(()=>mergeImport(live,incoming,rememberRecords(live)),/摘要/);
  const both = fixture();
  both.papers.push(incoming.papers[0]);
  assert.throws(()=>mergeImport(live,both,rememberRecords(live)),/编号重复/);
});

test('restore rejects stale deletion of a paper or just one child', () => {
  const live = fixture(), seen = rememberRecords(live);
  live.notes = [];
  assert.throws(()=>mergeImport(live,fixture(),seen),/移除/);
  assert.throws(()=>mergeImport(emptyState(),fixture(),seen),/移除/);
});
