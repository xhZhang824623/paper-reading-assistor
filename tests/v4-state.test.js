import test from 'node:test';
import assert from 'node:assert/strict';
import {
  V4_PREFS_KEY,
  V4_PIPS_KEY,
  V4_CROP_PREFIX,
  V4_NOTE_DRAFT_PREFIX,
  MAX_PIP_CARDS,
  readV4Prefs,
  writeV4Prefs,
  clearAllV4UiState,
  normalizeCropRect,
  clampAndSnapPipRect,
  defaultSpawnPipRect,
  upsertPipCard,
  readPipCards,
  removePipStateForPaper,
  writePipNoteDraftRecord,
  readAllPipNoteDraftRecords,
  removePipNoteDraftRecord,
  stageOfStatus,
  statusForStageDrop,
  groupPapersByStage,
  shortPaperChipLabel,
  highlightTokens,
  searchCommandIndex,
  buildSynthesisMatrix,
} from '../src/ui/v4-state.js';

function createMockStorage({ maxBytes = Infinity } = {}) {
  const map = new Map();
  const totalBytes = () => [...map.entries()].reduce((sum, [k, v]) => sum + k.length + v.length, 0);
  return {
    get length() { return map.size; },
    key(i) { return [...map.keys()][i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) {
      const str = String(v);
      const prev = map.get(k) || '';
      if (totalBytes() - prev.length + k.length + str.length > maxBytes) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      map.set(k, str);
    },
    removeItem(k) { map.delete(k); },
    _map: map,
  };
}

test('normalizeCropRect clamps normalized bounds and rejects tiny clicks', () => {
  assert.equal(normalizeCropRect(null), null);
  assert.equal(normalizeCropRect({ x: 0.2, y: 0.3, w: 0.005, h: 0.2 }), null);
  assert.deepEqual(normalizeCropRect({ x: -0.1, y: 0.25, w: 0.6, h: 0.9 }), {
    x: 0,
    y: 0.25,
    w: 0.6,
    h: 0.75,
  });
});

test('clampAndSnapPipRect keeps PiP inside viewport and snaps to magnetic edges', () => {
  // Offscreen drag left/top gets clamped and snapped to leftSafe (64) & topSafe (64)
  const snappedTL = clampAndSnapPipRect(
    { x: 55, y: 70, w: 320, h: 220, collapsed: false },
    { width: 1440, height: 900 },
  );
  assert.equal(snappedTL.x, 64);
  assert.equal(snappedTL.y, 64);
  assert.equal(snappedTL.snappedX, 'left');
  assert.equal(snappedTL.snappedY, 'top');

  // Drag far beyond bottom-right clamps cleanly inside 1440x900
  const clampedBR = clampAndSnapPipRect(
    { x: 2000, y: 1500, w: 360, h: 240, collapsed: false },
    { width: 1440, height: 900 },
  );
  assert.equal(clampedBR.x, 1440 - 360 - 12);
  assert.equal(clampedBR.y, 900 - 240 - 14);
  assert.equal(clampedBR.snappedX, 'right');
  assert.equal(clampedBR.snappedY, 'bottom');

  // Narrow 390px viewport shrinks overly wide PiP so it never overflows
  const narrow = clampAndSnapPipRect(
    { x: 100, y: 120, w: 500, h: 240, collapsed: false },
    { width: 390, height: 740 },
  );
  assert.ok(narrow.w <= 390 - 24);
  assert.ok(narrow.x >= 12 && narrow.x + narrow.w <= 390 - 12);
});

test('upsertPipCard enforces MAX_PIP_CARDS, deduplicates note/review pins, and survives full localStorage quota', () => {
  const storage = createMockStorage({ maxBytes: 1800 });
  storage.setItem('paper-reading-keys-v2', '{"openai":{"apiKey":"KEEP_ME"}}');
  storage.setItem('pr-ui-review-draft:p1', '{"v":1,"touched":{"summary":"draft"}}');

  let cards = [];
  for (let i = 1; i <= 5; i++) {
    const res = upsertPipCard(cards, {
      kind: 'crop',
      paperId: 'p1',
      paperTitle: 'Visuomotor Chunking',
      title: `Fig.${i}`,
      page: i,
      rect: { x: 0.1, y: 0.1, w: 0.5, h: 0.3 },
      imageDataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(600),
    }, { width: 1440, height: 900 }, { storage });
    cards = res.cards;
  }

  assert.equal(cards.length, MAX_PIP_CARDS);
  assert.deepEqual(cards.map(c => c.page), [2, 3, 4, 5]);

  // Deduplicate review pin on same paper
  const r1 = upsertPipCard(cards, { kind: 'review', paperId: 'p1', title: 'Review' }, { width: 1440, height: 900 }, { storage });
  const r2 = upsertPipCard(r1.cards, { kind: 'review', paperId: 'p1', title: 'Review Updated' }, { width: 1440, height: 900 }, { storage });
  assert.equal(r2.cards.filter(c => c.kind === 'review').length, 1);
  assert.equal(r2.active.title, 'Review Updated');

  // External keys (API keys & review drafts) are 100% untouched even under tight quota!
  assert.equal(storage.getItem('paper-reading-keys-v2'), '{"openai":{"apiKey":"KEEP_ME"}}');
  assert.equal(storage.getItem('pr-ui-review-draft:p1'), '{"v":1,"touched":{"summary":"draft"}}');

  const reloaded = readPipCards({ storage });
  assert.equal(reloaded.length, MAX_PIP_CARDS);

  writeV4Prefs({ boardMode: 'list', filmstripOpen: true }, { storage });
  assert.equal(readV4Prefs({ storage }).boardMode, 'list');
  assert.equal(readV4Prefs({ storage }).filmstripOpen, true);

  clearAllV4UiState({ storage });
  assert.equal(storage.getItem(V4_PREFS_KEY), null);
  assert.equal(storage.getItem(V4_PIPS_KEY), null);
  assert.ok(![...storage._map.keys()].some(k => k.startsWith(V4_CROP_PREFIX)));
  assert.equal(storage.getItem('paper-reading-keys-v2'), '{"openai":{"apiKey":"KEEP_ME"}}');
});

test('Stage Kanban mapping partitions statuses losslessly across 3 swimlanes', () => {
  assert.equal(stageOfStatus('inbox'), 'inbox');
  assert.equal(stageOfStatus('reading'), 'reading');
  assert.equal(stageOfStatus('parked'), 'reading');
  assert.equal(stageOfStatus('read'), 'synthesized');
  assert.equal(stageOfStatus('reviewed'), 'synthesized');
  assert.equal(stageOfStatus('archived'), 'synthesized');

  assert.equal(statusForStageDrop('inbox', 'reading', false), 'inbox');
  assert.equal(statusForStageDrop('reading', 'inbox', false), 'reading');
  assert.equal(statusForStageDrop('synthesized', 'reading', false), 'read');
  assert.equal(statusForStageDrop('synthesized', 'reading', true), 'reviewed');
  assert.equal(statusForStageDrop('synthesized', 'archived', true), 'archived');

  const grouped = groupPapersByStage([
    { paper: { id: '1', status: 'inbox' } },
    { paper: { id: '2', status: 'reading' } },
    { paper: { id: '3', status: 'parked' } },
    { paper: { id: '4', status: 'reviewed' } },
  ]);
  assert.deepEqual(grouped.inbox.map(x => x.paper.id), ['1']);
  assert.deepEqual(grouped.reading.map(x => x.paper.id), ['2', '3']);
  assert.deepEqual(grouped.synthesized.map(x => x.paper.id), ['4']);
  assert.equal(shortPaperChipLabel({ title: 'Action Chunking for Surgical Suturing', authors: 'Ming Chen, Wei Wang', year: '2026' }, 20), "Chen '26 · Action Chunking for…");
});

test('searchCommandIndex & buildSynthesisMatrix index papers, notes, questions, reviews, terms & pair-split actions', () => {
  const state = {
    current: { paperId: 'p1' },
    settings: { theme: 'light' },
    papers: [
      { id: 'p1', title: 'Receding-Horizon Visuomotor Action Chunking', authors: 'Chen, Liu', year: '2026', venue: 'IEEE TMI', category: '手术机器人', status: 'reading', readerPos: { page: 3 } },
      { id: 'p2', title: 'Dynamic 3D Gaussian Strain Field', authors: 'Wang, Zhao', year: '2026', venue: 'CVPR', category: '计算机视觉', status: 'reviewed', readerPos: { page: 4 } },
    ],
    notes: [
      { id: 'n1', paperId: 'p1', type: 'question', resolved: false, quote: 'purely visual policies lack an explicit force safety barrier', text: 'Need strain barrier >8mm', anchor: { page: 3 } },
      { id: 'n2', paperId: 'p2', type: 'comment', quote: 'derive real-time Cauchy surface strain barrier at 38.4 FPS', text: 'Matches CBF safety barrier', anchor: { page: 4 } },
    ],
    reviews: {
      p2: { human: { summary: '3DGS surface strain estimation without force sensors.', takeaways: '38.4 FPS real-time strain.', gaps: 'Specular occlusion.' } },
    },
    knowledge: [
      { id: 'k1', paperId: 'p1', kind: 'concept', term: 'Control Barrier Function', meaning: 'Forward-invariant safety barrier constraint', note: '', example: '', contexts: [{ paperId: 'p1', sentence: 'CBF safety barrier', page: 3 }] },
    ],
  };

  const res = searchCommandIndex(state, 'safety barrier');
  assert.ok(res.counts.hits >= 3);
  // Dynamic dual-paper split action synthesized when >=2 papers match!
  assert.equal(res.items[0].actionId, 'open-split-pair');
  assert.equal(res.items[0].leftPaperId, 'p1');
  assert.equal(res.items[0].rightPaperId, 'p2');

  const tokens = highlightTokens('derive real-time Cauchy surface strain barrier', 'strain barrier');
  assert.ok(tokens.filter(t => t.match).length >= 2);

  const matrix = buildSynthesisMatrix(state, { q: 'strain' });
  assert.equal(matrix.length, 2);
  const p2Row = matrix.find(r => r.paper.id === 'p2');
  assert.equal(p2Row.hasExplicitReview, true);
  assert.deepEqual(p2Row.pages, [4]);
});

test('Family A & E regressions: quota session pref priority, custom caption preservation, drawer avoidance, paper purge & unclear event indexing', () => {
  // P2-1: Session memory overrides stale persisted localStorage preference when quota is exhausted
  let enforceTightQuota = false;
  const baseStorage = createMockStorage();
  const storage = {
    get length() { return baseStorage.length; },
    key(i) { return baseStorage.key(i); },
    getItem(k) { return baseStorage.getItem(k); },
    setItem(k, v) {
      if (enforceTightQuota) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      baseStorage.setItem(k, v);
    },
    removeItem(k) { baseStorage.removeItem(k); },
  };
  writeV4Prefs({ boardMode: 'list', knowledgeMode: 'stream' }, { storage });
  assert.equal(readV4Prefs({ storage }).boardMode, 'list');
  enforceTightQuota = true;
  // Next write fails storage.setItem due to quota, but session read must reflect newer choice
  writeV4Prefs({ boardMode: 'kanban', knowledgeMode: 'matrix' }, { storage });
  assert.equal(JSON.parse(storage.getItem(V4_PREFS_KEY)).boardMode, 'list');
  assert.equal(readV4Prefs({ storage }).boardMode, 'kanban');
  assert.equal(readV4Prefs({ storage }).knowledgeMode, 'matrix');

  // P1-2: Re-pinning same page preserves userEditedCaption over auto sectionLabel
  const cleanStore = createMockStorage();
  let res = upsertPipCard([], {
    kind: 'page',
    paperId: 'alpha',
    title: '整页对照 · Alpha chapter · P.01',
    page: 1,
    caption: 'Alpha chapter',
    autoCaption: 'Alpha chapter',
  }, { width: 1440, height: 900 }, { storage: cleanStore });
  res.cards[0].caption = 'saved user caption';
  res.cards[0].userEditedCaption = true;
  res = upsertPipCard(res.cards, {
    kind: 'page',
    paperId: 'alpha',
    title: '整页对照 · Alpha chapter · P.01',
    page: 1,
    caption: 'Alpha chapter',
    autoCaption: 'Alpha chapter',
  }, { width: 1440, height: 900 }, { storage: cleanStore });
  assert.equal(res.cards.length, 1);
  assert.equal(res.active.caption, 'saved user caption');
  assert.equal(res.active.userEditedCaption, true);

  // P1-9: Spawning or re-focusing PiP card avoids visible right (#assistant) and left (#outlinePanel) drawers
  const spawned = defaultSpawnPipRect([], { width: 1440, height: 900 }, 'note', {
    leftInset: 64,
    rightInset: 450,
    topInset: 76,
  });
  assert.ok(spawned.x >= 64);
  assert.ok(spawned.x + spawned.w <= 1440 - 450, `Expected card right ${spawned.x + spawned.w} <= 990`);

  // P1-1 & P1-10: Note draft staging & complete paper purge (even when last paper is deleted)
  writePipNoteDraftRecord('n1', { v: 1, paperId: 'alpha', noteId: 'n1', text: 'draft note', base: '' }, { storage: cleanStore });
  assert.equal(readAllPipNoteDraftRecords({ storage: cleanStore }).length, 1);
  upsertPipCard(res.cards, {
    kind: 'crop',
    paperId: 'alpha',
    page: 2,
    imageDataUrl: 'data:image/jpeg;base64,BBBB',
  }, { width: 1440, height: 900 }, { storage: cleanStore });
  writeV4Prefs({ splitPaperId: 'alpha', splitPage: 2 }, { storage: cleanStore });

  const survivors = removePipStateForPaper('alpha', { storage: cleanStore });
  assert.equal(survivors.length, 0);
  assert.deepEqual(readPipCards({ storage: cleanStore }), []);
  assert.ok(![...cleanStore._map.keys()].some(k => k.startsWith(V4_CROP_PREFIX)));
  assert.ok(![...cleanStore._map.keys()].some(k => k.startsWith(V4_NOTE_DRAFT_PREFIX)));
  assert.equal(readV4Prefs({ storage: cleanStore }).splitPaperId, null);
  removePipNoteDraftRecord('n1', { storage: cleanStore });

  // P1-13: searchCommandIndex indexes events with feedback === 'unclear'
  const indexed = searchCommandIndex({
    papers: [{ id: 'alpha', title: 'Alpha Paper', authors: 'Smith', year: '2025', status: 'reading', hasPdf: true }],
    notes: [],
    reviews: {},
    knowledge: [],
    events: [
      { id: 'ev-unclear', paperId: 'alpha', feedback: 'unclear', question: 'UniqueUnclearDerivation', quote: 'Eq. 7 Jacobian', response: 'Answer', anchor: { kind: 'pdf', page: 3 } },
      { id: 'ev-ok', paperId: 'alpha', feedback: 'understood', question: 'ResolvedEvent', quote: '', response: 'Ok' },
    ],
  }, 'UniqueUnclearDerivation');
  assert.equal(indexed.counts.hits, 1);
  assert.equal(indexed.items[0].id, 'event:ev-unclear');
  assert.equal(indexed.items[0].href, '#/read/alpha/event/ev-unclear');
  assert.equal(indexed.items[0].page, 3);
});
