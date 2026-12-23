import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DRAFT_PREFIX,
  QUOTA_WARNING,
  stageReviewDraftField,
  markReviewDraftInFlight,
  acknowledgeReviewDraft,
  clearUnprotectedReviewDraft,
  hasUnprotectedReviewDrafts,
  getReviewDraftConflicts,
  dismissReviewDraftConflicts,
  reconcilePendingReviewDrafts,
  readReviewDraft,
  createImmediateSingleFlightCommitter,
} from '../src/ui/review-draft.js';

function createMemoryStorage({ quotaChars = Infinity } = {}) {
  const map = new Map();
  const used = () => {
    let total = 0;
    for (const [k, v] of map) total += k.length + v.length;
    return total;
  };
  return {
    get length() { return map.size; },
    key(i) { return Array.from(map.keys())[i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) {
      const str = String(v);
      const prev = map.get(k);
      const delta = (prev === undefined ? k.length : 0) + str.length - (prev?.length || 0);
      if (used() + delta > quotaChars) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      map.set(k, str);
    },
    removeItem(k) { map.delete(k); },
  };
}

function createMockStore(papers, reviews = {}) {
  const saves = [];
  return {
    saves,
    state: {
      papers: papers.map(id => ({ id, title: id })),
      reviews: structuredClone(reviews),
    },
    save(form = null) {
      saves.push({ form, snapshot: structuredClone(this.state.reviews) });
      return { ok: true, durable: Promise.resolve() };
    },
  };
}

test('rapid keystrokes preserve initial durable base and replay cleanly into store on reload', async () => {
  const storage = createMemoryStorage();
  stageReviewDraftField('p1', 'summary', 'b', 'initial-S', { storage });
  stageReviewDraftField('p1', 'summary', 'ba', 'initial-S', { storage });
  stageReviewDraftField('p1', 'summary', 'batch0-S', 'initial-S', { storage });
  stageReviewDraftField('p1', 'takeaways', 'batch0-T', 'initial-T', { storage });
  stageReviewDraftField('p1', 'gaps', 'batch0-G', 'initial-G', { storage });

  const draft = readReviewDraft('p1', { storage });
  assert.deepEqual(draft.base, { summary: 'initial-S', takeaways: 'initial-T', gaps: 'initial-G' });
  assert.deepEqual(draft.touched, { summary: 'batch0-S', takeaways: 'batch0-T', gaps: 'batch0-G' });

  const store = createMockStore(['p1'], {
    p1: { human: { summary: 'initial-S', takeaways: 'initial-T', gaps: 'initial-G' }, draftAt: null },
  });
  const res = await reconcilePendingReviewDrafts(store, { storage });
  assert.equal(res.applied, 3);
  assert.equal(res.conflicts, 0);
  assert.deepEqual(store.state.reviews.p1.human, {
    summary: 'batch0-S',
    takeaways: 'batch0-T',
    gaps: 'batch0-G',
  });
  assert.equal(store.saves.length, 1);
  assert.deepEqual(store.saves[0].form, {
    paperId: 'p1',
    before: { summary: 'initial-S', takeaways: 'initial-T', gaps: 'initial-G' },
  });
  assert.equal(storage.getItem(DRAFT_PREFIX + 'p1'), null);
});

test('acknowledgeReviewDraft advances base when newer edits arrived while earlier save was in flight', async () => {
  const storage = createMemoryStorage();
  stageReviewDraftField('p1', 'summary', 'v1', 'v0', { storage });
  markReviewDraftInFlight('p1', { summary: 'v1' }, { storage });
  // User continues typing v2 before v1 finishes IndexedDB tx.oncomplete
  stageReviewDraftField('p1', 'summary', 'v2', 'v0', { storage });

  // Case A: reload happens right after v1 hit IDB but before acknowledge ran
  const storeMid = createMockStore(['p1'], {
    p1: { human: { summary: 'v1', takeaways: '', gaps: '' } },
  });
  const copyStorage = createMemoryStorage();
  copyStorage.setItem(DRAFT_PREFIX + 'p1', storage.getItem(DRAFT_PREFIX + 'p1'));
  const midRes = await reconcilePendingReviewDrafts(storeMid, { storage: copyStorage });
  assert.equal(midRes.applied, 1);
  assert.equal(storeMid.state.reviews.p1.human.summary, 'v2');

  // Case B: v1 acknowledges while tab stays open, advancing base to v1 while keeping touched=v2
  acknowledgeReviewDraft('p1', { summary: 'v1' }, 0, { storage });
  const afterV1 = readReviewDraft('p1', { storage });
  assert.equal(afterV1.base.summary, 'v1');
  assert.equal(afterV1.touched.summary, 'v2');

  // When v2 acknowledges, the draft key is completely removed
  acknowledgeReviewDraft('p1', { summary: 'v2' }, 0, { storage });
  assert.equal(storage.getItem(DRAFT_PREFIX + 'p1'), null);
});

test('reconcilePendingReviewDrafts never overwrites concurrent edits saved by another tab', async () => {
  const storage = createMemoryStorage();
  stageReviewDraftField('p1', 'summary', 'tabA-summary', 'old-summary', { storage });
  stageReviewDraftField('p1', 'takeaways', 'tabA-takeaways', 'old-takeaways', { storage });

  // Tab B modified `summary` to `tabB-newer`, while `takeaways` stayed `old-takeaways`
  const store = createMockStore(['p1'], {
    p1: { human: { summary: 'tabB-newer', takeaways: 'old-takeaways', gaps: '' } },
  });
  const res = await reconcilePendingReviewDrafts(store, { storage });
  assert.equal(res.applied, 1);
  assert.equal(res.conflicts, 1);
  assert.equal(store.state.reviews.p1.human.summary, 'tabB-newer');
  assert.equal(store.state.reviews.p1.human.takeaways, 'tabA-takeaways');

  const conflicts = getReviewDraftConflicts('p1', { storage });
  assert.equal(conflicts.summary.draft, 'tabA-summary');
  assert.equal(conflicts.summary.stored, 'tabB-newer');

  dismissReviewDraftConflicts('p1', { storage });
  assert.equal(getReviewDraftConflicts('p1', { storage }), null);
  assert.equal(storage.getItem(DRAFT_PREFIX + 'p1'), null);
});

test('reconcilePendingReviewDrafts cleans up deleted papers and already-persisted drafts without saving', async () => {
  const storage = createMemoryStorage();
  stageReviewDraftField('deleted-paper', 'summary', 'orphan', '', { storage });
  stageReviewDraftField('p1', 'summary', 'already-saved', 'old', { storage });

  const store = createMockStore(['p1'], {
    p1: { human: { summary: 'already-saved', takeaways: '', gaps: '' } },
  });
  const res = await reconcilePendingReviewDrafts(store, { storage });
  assert.equal(res.applied, 0);
  assert.equal(store.saves.length, 0);
  assert.equal(storage.getItem(DRAFT_PREFIX + 'deleted-paper'), null);
  assert.equal(storage.getItem(DRAFT_PREFIX + 'p1'), null);
});

test('quota exhaustion evicts stale draft keys first, and marks unprotectedPending when external keys fill quota', () => {
  // 1. Stale draft eviction rescues setItem
  const tight = createMemoryStorage({ quotaChars: 460 });
  stageReviewDraftField('old-deleted', 'summary', 'x'.repeat(180), '', { storage: tight });
  const rescued = stageReviewDraftField('p1', 'summary', 'fresh-summary', '', {
    storage: tight,
    validPaperIds: new Set(['p1']),
  });
  assert.equal(rescued.saved, true);
  assert.equal(hasUnprotectedReviewDrafts(), false);
  assert.equal(tight.getItem(DRAFT_PREFIX + 'old-deleted'), null);

  // 2. External non-draft keys fill 100% of quota -> triggers unprotectedPending until durable ack
  const full = createMemoryStorage({ quotaChars: 100 });
  full.setItem('external-blocker', 'z'.repeat(80));
  const blocked = stageReviewDraftField('p2', 'summary', 'important-unsaved-edit', '', {
    storage: full,
    validPaperIds: new Set(['p2']),
  });
  assert.equal(blocked.saved, false);
  assert.ok(blocked.unprotectedToken > 0);
  assert.equal(hasUnprotectedReviewDrafts(), true);
  assert.equal(hasUnprotectedReviewDrafts('p2'), true);

  clearUnprotectedReviewDraft('p2', blocked.unprotectedToken);
  assert.equal(hasUnprotectedReviewDrafts(), false);
});

test('P1-11 createImmediateSingleFlightCommitter fires at 0ms microtask and coalesces concurrent bursts without write storm', async () => {
  assert.match(QUOTA_WARNING, /请勿强制刷新/);
  let callCount = 0;
  const resolvers = [];
  const committer = createImmediateSingleFlightCommitter(() => {
    callCount++;
    return new Promise(resolve => resolvers.push(resolve));
  });

  // Burst 1: 4 rapid keystrokes in the same tick coalesce into 1 microtask save
  committer.triggerImmediate();
  committer.triggerImmediate();
  committer.triggerImmediate();
  committer.triggerImmediate();
  assert.equal(callCount, 0);
  await Promise.resolve();
  assert.equal(callCount, 1);

  // Burst 2: 5 more keystrokes while IndexedDB save #1 is still in flight -> 0 concurrent writes, 1 follow-up queued
  for (let i = 0; i < 5; i++) committer.triggerImmediate();
  await Promise.resolve();
  assert.equal(callCount, 1);

  // Save #1 finishes -> coalesced save #2 fires automatically!
  resolvers.shift()();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(callCount, 2);

  // Save #2 finishes with no further edits -> idle
  resolvers.shift()();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(callCount, 2);
});
