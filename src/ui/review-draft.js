// Lightweight per-paper synchronous review draft protection (< 2 KB in localStorage).
// Bridges fast reloads (0–650 ms) on large libraries (> 4 MB) where full-state
// localStorage journaling is skipped while async IndexedDB writes are still in flight,
// without modifying src/state/* or clobbering concurrent edits from another tab.

export const DRAFT_PREFIX = 'pr-ui-review-draft:';
export const REVIEW_FIELDS = ['summary', 'takeaways', 'gaps'];
export const REVIEW_FIELD_LABELS = {
  summary: '核心总结',
  takeaways: '研究收获',
  gaps: '待解空白',
};
export const QUOTA_WARNING = '浏览器本地草稿空间已满，正在直接写入数据库，请勿强制刷新';

const MAX_DRAFTS = 12;
let localUnprotectedSeq = 0;
const unprotectedSeqByPaper = new Map();
const activeReviewEditorFlushers = new Set();

export function registerReviewEditorFlusher(fn) {
  if (typeof fn !== 'function') return () => {};
  activeReviewEditorFlushers.add(fn);
  return () => activeReviewEditorFlushers.delete(fn);
}

export function flushAllActiveReviewEditors() {
  for (const fn of [...activeReviewEditorFlushers]) {
    try { fn(); } catch {}
  }
}

function defaultStorage() {
  try {
    return typeof globalThis.localStorage !== 'undefined' && globalThis.localStorage
      ? globalThis.localStorage
      : null;
  } catch {
    return null;
  }
}

function listDraftKeys(storage) {
  if (!storage) return [];
  const out = [];
  try {
    const len = typeof storage.length === 'number' ? storage.length : Object.keys(storage).length;
    if (typeof storage.key === 'function' && typeof storage.length === 'number') {
      for (let i = 0; i < len; i++) {
        const k = storage.key(i);
        if (k && k.startsWith(DRAFT_PREFIX)) out.push(k);
      }
    } else {
      for (const k of Object.keys(storage)) {
        if (k.startsWith(DRAFT_PREFIX)) out.push(k);
      }
    }
  } catch {}
  return out;
}

export function readReviewDraft(paperId, options = {}) {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  if (!storage || !paperId) return null;
  try {
    const raw = storage.getItem(DRAFT_PREFIX + paperId);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      v: 1,
      paperId: String(parsed.paperId || paperId),
      rev: Number(parsed.rev) || 0,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      base: parsed.base && typeof parsed.base === 'object' ? { ...parsed.base } : {},
      touched: parsed.touched && typeof parsed.touched === 'object' ? { ...parsed.touched } : {},
      inFlight: parsed.inFlight && typeof parsed.inFlight === 'object' ? { ...parsed.inFlight } : {},
      conflicts: parsed.conflicts && typeof parsed.conflicts === 'object' ? { ...parsed.conflicts } : {},
    };
  } catch {
    return null;
  }
}

function isDraftEmpty(rec) {
  return !rec
    || (Object.keys(rec.touched || {}).length === 0 && Object.keys(rec.conflicts || {}).length === 0);
}

function evictStaleDrafts(storage, keepPaperId, validPaperIds = null) {
  const keys = listDraftKeys(storage);
  const survivors = [];
  for (const key of keys) {
    const id = key.slice(DRAFT_PREFIX.length);
    if (id === keepPaperId) continue;
    if (!id || (validPaperIds && !validPaperIds.has(id))) {
      try { storage.removeItem(key); } catch {}
      continue;
    }
    const rec = readReviewDraft(id, { storage });
    if (!rec || Object.keys(rec.touched || {}).length === 0) {
      try { storage.removeItem(key); } catch {}
      continue;
    }
    survivors.push({ key, updatedAt: rec.updatedAt || '' });
  }
  if (survivors.length >= MAX_DRAFTS) {
    survivors.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    while (survivors.length >= MAX_DRAFTS) {
      const victim = survivors.shift();
      try { storage.removeItem(victim.key); } catch {}
    }
  }
}

function writeDraftRecord(paperId, rec, storage, validPaperIds = null) {
  const key = DRAFT_PREFIX + paperId;
  if (isDraftEmpty(rec)) {
    try { storage?.removeItem(key); } catch {}
    unprotectedSeqByPaper.delete(paperId);
    return { saved: true, unprotectedToken: 0 };
  }
  if (!storage) {
    const token = ++localUnprotectedSeq;
    unprotectedSeqByPaper.set(paperId, token);
    return { saved: false, unprotectedToken: token };
  }
  const payload = JSON.stringify(rec);
  try {
    storage.setItem(key, payload);
    unprotectedSeqByPaper.delete(paperId);
    return { saved: true, unprotectedToken: 0 };
  } catch {
    evictStaleDrafts(storage, paperId, validPaperIds);
    try {
      storage.setItem(key, payload);
      unprotectedSeqByPaper.delete(paperId);
      return { saved: true, unprotectedToken: 0 };
    } catch (err) {
      const token = ++localUnprotectedSeq;
      unprotectedSeqByPaper.set(paperId, token);
      return { saved: false, unprotectedToken: token, error: err };
    }
  }
}

// Synchronously stage a single edited field right on `input`, preserving the original
// durable baseline across rapid keystrokes until IndexedDB durability is confirmed.
export function stageReviewDraftField(paperId, field, value, durableBaseValue, options = {}) {
  if (!paperId || !REVIEW_FIELDS.includes(field)) return { saved: true, unprotectedToken: 0 };
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  const validPaperIds = options.validPaperIds || null;
  const rec = readReviewDraft(paperId, { storage }) || {
    v: 1,
    paperId,
    rev: 0,
    updatedAt: '',
    base: {},
    touched: {},
    inFlight: {},
    conflicts: {},
  };
  const nextVal = String(value ?? '');
  const baseVal = String(durableBaseValue ?? '');
  if (!(field in rec.base)) rec.base[field] = baseVal;
  if (rec.conflicts) delete rec.conflicts[field];

  const hasInFlight = Array.isArray(rec.inFlight?.[field]) && rec.inFlight[field].length > 0;
  if (nextVal === rec.base[field] && !hasInFlight) {
    delete rec.touched[field];
    delete rec.base[field];
  } else {
    rec.touched[field] = nextVal;
  }
  rec.rev = (Number(rec.rev) || 0) + 1;
  rec.updatedAt = new Date().toISOString();
  return writeDraftRecord(paperId, rec, storage, validPaperIds);
}

// Record values handed to an in-flight `store.save()` so that if an earlier queued save
// lands in IndexedDB right as the tab unloads while a newer edit is still pending,
// startup reconciliation recognizes this tab's intermediate value as its own lineage.
export function markReviewDraftInFlight(paperId, savedFields, options = {}) {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  if (!storage || !paperId || !savedFields) return;
  const rec = readReviewDraft(paperId, { storage });
  if (!rec) return;
  let changed = false;
  for (const [field, val] of Object.entries(savedFields)) {
    if (!REVIEW_FIELDS.includes(field)) continue;
    const str = String(val ?? '');
    const list = Array.isArray(rec.inFlight[field]) ? rec.inFlight[field] : [];
    if (!list.includes(str)) {
      rec.inFlight[field] = [...list, str].slice(-4);
      changed = true;
    }
  }
  if (changed) {
    try { storage.setItem(DRAFT_PREFIX + paperId, JSON.stringify(rec)); } catch {}
  }
}

// Retire or advance draft baselines ONLY after `res.durable` (IndexedDB tx.oncomplete) resolves.
export function acknowledgeReviewDraft(paperId, persistedFields, maxUnprotectedToken = 0, options = {}) {
  if (maxUnprotectedToken > 0) clearUnprotectedReviewDraft(paperId, maxUnprotectedToken);
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  if (!storage || !paperId || !persistedFields) return;
  const rec = readReviewDraft(paperId, { storage });
  if (!rec) return;
  for (const [field, rawVal] of Object.entries(persistedFields)) {
    if (!REVIEW_FIELDS.includes(field)) continue;
    const persistedVal = String(rawVal ?? '');
    if (!(field in rec.touched)) {
      delete rec.base[field];
      delete rec.inFlight[field];
      continue;
    }
    if (rec.touched[field] === persistedVal) {
      delete rec.touched[field];
      delete rec.base[field];
      delete rec.inFlight[field];
    } else {
      rec.base[field] = persistedVal;
      if (Array.isArray(rec.inFlight[field])) {
        rec.inFlight[field] = rec.inFlight[field].filter(v => v !== persistedVal);
        if (!rec.inFlight[field].length) delete rec.inFlight[field];
      }
    }
  }
  if (isDraftEmpty(rec)) {
    try { storage.removeItem(DRAFT_PREFIX + paperId); } catch {}
  } else {
    try { storage.setItem(DRAFT_PREFIX + paperId, JSON.stringify(rec)); } catch {}
  }
}

export function clearUnprotectedReviewDraft(paperId, maxToken = Infinity) {
  const cur = unprotectedSeqByPaper.get(paperId);
  if (cur !== undefined && cur <= maxToken) unprotectedSeqByPaper.delete(paperId);
}

export function hasUnprotectedReviewDrafts(paperId = null) {
  if (paperId) return unprotectedSeqByPaper.has(paperId);
  return unprotectedSeqByPaper.size > 0;
}

export function getReviewDraftConflicts(paperId, options = {}) {
  const rec = readReviewDraft(paperId, options);
  if (!rec || !rec.conflicts || !Object.keys(rec.conflicts).length) return null;
  return rec.conflicts;
}

export function formatReviewDraftConflicts(conflicts) {
  if (!conflicts) return '';
  return REVIEW_FIELDS
    .filter(f => conflicts[f])
    .map(f => `${REVIEW_FIELD_LABELS[f]}：${conflicts[f].draft}`)
    .join('\n');
}

export function dismissReviewDraftConflicts(paperId, options = {}) {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  if (!storage || !paperId) return;
  const rec = readReviewDraft(paperId, { storage });
  if (!rec) return;
  rec.conflicts = {};
  if (isDraftEmpty(rec)) {
    try { storage.removeItem(DRAFT_PREFIX + paperId); } catch {}
  } else {
    try { storage.setItem(DRAFT_PREFIX + paperId, JSON.stringify(rec)); } catch {}
  }
}

export function clearReviewDraft(paperId, options = {}) {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  unprotectedSeqByPaper.delete(paperId);
  if (!storage || !paperId) return;
  try { storage.removeItem(DRAFT_PREFIX + paperId); } catch {}
}

export function clearAllReviewDrafts(options = {}) {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  unprotectedSeqByPaper.clear();
  for (const key of listDraftKeys(storage)) {
    try { storage.removeItem(key); } catch {}
  }
}

function ensureReviewRecord(state, paperId) {
  state.reviews ||= {};
  if (!state.reviews[paperId]) {
    state.reviews[paperId] = {
      ai: null,
      human: { summary: '', takeaways: '', gaps: '' },
      legacy: null,
      draftAt: null,
      savedAt: null,
    };
  }
  state.reviews[paperId].human ||= { summary: '', takeaways: '', gaps: '' };
  return state.reviews[paperId];
}

// Reconcile any unacknowledged lightweight review drafts right after `store.init()`
// and wait for `res.durable` so IndexedDB `app_state` and UI views are 100% consistent
// before first route render or backup export, without clobbering concurrent tab saves.
export async function reconcilePendingReviewDrafts(storeInstance, options = {}) {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  if (!storage || !storeInstance?.state) return { applied: 0, conflicts: 0, cleaned: 0 };
  const keys = listDraftKeys(storage);
  if (!keys.length) return { applied: 0, conflicts: 0, cleaned: 0 };

  const paperIds = new Set((storeInstance.state.papers || []).map(p => p.id));
  let applied = 0, conflicts = 0, cleaned = 0;
  const durablePromises = [];

  for (const key of keys) {
    const paperId = key.slice(DRAFT_PREFIX.length);
    if (!paperId || !paperIds.has(paperId)) {
      try { storage.removeItem(key); } catch {}
      cleaned++;
      continue;
    }
    const rec = readReviewDraft(paperId, { storage });
    if (!rec) {
      try { storage.removeItem(key); } catch {}
      cleaned++;
      continue;
    }

    const rev = ensureReviewRecord(storeInstance.state, paperId);
    const touched = rec.touched || {};
    const before = {};
    const appliedFields = {};
    const nextConflicts = { ...(rec.conflicts || {}) };

    for (const field of REVIEW_FIELDS) {
      if (!(field in touched)) continue;
      const draftVal = String(touched[field] ?? '');
      const curVal = String(rev.human[field] ?? '');
      const baseVal = String(rec.base?.[field] ?? '');
      const inFlightList = Array.isArray(rec.inFlight?.[field]) ? rec.inFlight[field] : [];

      if (curVal === draftVal) {
        delete rec.touched[field];
        delete rec.base[field];
        delete rec.inFlight[field];
        delete nextConflicts[field];
      } else if (curVal === baseVal || inFlightList.includes(curVal)) {
        before[field] = curVal;
        rev.human[field] = draftVal;
        appliedFields[field] = draftVal;
        delete nextConflicts[field];
        applied++;
      } else {
        // Another tab modified and persisted this field; keep `curVal` intact!
        nextConflicts[field] = {
          draft: draftVal,
          base: baseVal,
          stored: curVal,
          at: rec.updatedAt || new Date().toISOString(),
        };
        delete rec.touched[field];
        delete rec.base[field];
        delete rec.inFlight[field];
        conflicts++;
      }
    }

    rec.conflicts = nextConflicts;

    if (Object.keys(before).length > 0) {
      rev.draftAt = rec.updatedAt || new Date().toISOString();
      try { storage.setItem(key, JSON.stringify(rec)); } catch {}
      const res = storeInstance.save({ paperId, before });
      if (res?.ok && res.durable) {
        durablePromises.push(res.durable.then(() => {
          acknowledgeReviewDraft(paperId, appliedFields, 0, { storage });
        }));
      } else if (res?.ok) {
        acknowledgeReviewDraft(paperId, appliedFields, 0, { storage });
      }
    } else if (isDraftEmpty(rec)) {
      try { storage.removeItem(key); } catch {}
      cleaned++;
    } else {
      try { storage.setItem(key, JSON.stringify(rec)); } catch {}
    }
  }

  if (durablePromises.length > 0) {
    await Promise.all(durablePromises);
  }
  return { applied, conflicts, cleaned };
}

// Single-flight 0ms microtask autosave scheduler when localStorage quota is full (`saved === false`),
// preventing both the 550ms dead-wait data loss window and concurrent IndexedDB write storms (fixes P1-11).
export function createImmediateSingleFlightCommitter(commitFn) {
  let microtaskQueued = false;
  let inFlightPromise = null;
  let pendingFollowUp = false;
  let disposed = false;

  const runCommit = () => {
    if (disposed) return;
    if (inFlightPromise) {
      pendingFollowUp = true;
      return;
    }
    let durable = null;
    try {
      durable = commitFn();
    } catch {
      return;
    }
    if (durable && typeof durable.then === 'function') {
      const p = Promise.resolve(durable).finally(() => {
        if (inFlightPromise === p) inFlightPromise = null;
        if (pendingFollowUp && !disposed) {
          pendingFollowUp = false;
          runCommit();
        }
      });
      inFlightPromise = p;
    }
  };

  return {
    triggerImmediate() {
      if (disposed) return;
      if (inFlightPromise) {
        pendingFollowUp = true;
        return;
      }
      if (microtaskQueued) return;
      microtaskQueued = true;
      queueMicrotask(() => {
        microtaskQueued = false;
        runCommit();
      });
    },
    flushSync() {
      microtaskQueued = false;
      pendingFollowUp = false;
      try { commitFn(); } catch {}
    },
    dispose() {
      disposed = true;
      pendingFollowUp = false;
    },
  };
}
