// V4 Chromeless & PiP Workspace State, Geometry, Kanban Stage Mapping, Command Index & Synthesis Matrix.
// Pure module with optional quota-safe localStorage persistence under independent `pr-v4-ui:*` keys.
// Never mutates or pollutes `src/state/*` (IndexedDB v4 / state.json) or `pr-ui-review-draft:*`.

import { PAPER_STATUS } from '../state/schema.js';
import { KIND_LABELS } from '../domain/knowledge.js';
import { compactPaperTitle, paperJumpHref } from './reading-model.js';

export const V4_STORAGE_PREFIX = 'pr-v4-ui:';
export const V4_PREFS_KEY = V4_STORAGE_PREFIX + 'prefs';
export const V4_PIPS_KEY = V4_STORAGE_PREFIX + 'pips';
export const V4_CROP_PREFIX = V4_STORAGE_PREFIX + 'crop:';
export const V4_NOTE_DRAFT_PREFIX = V4_STORAGE_PREFIX + 'note-draft:';
export const MAX_PIP_CARDS = 4;

const memoryByBackend = new WeakMap();
const nullBackendMemory = new Map();

function memFor(storage) {
  if (!storage || typeof storage !== 'object') return nullBackendMemory;
  let m = memoryByBackend.get(storage);
  if (!m) {
    m = new Map();
    memoryByBackend.set(storage, m);
  }
  return m;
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

function listPrefixedKeys(storage, prefix) {
  if (!storage) return [];
  const out = [];
  try {
    if (typeof storage.key === 'function' && typeof storage.length === 'number') {
      for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (k && k.startsWith(prefix)) out.push(k);
      }
    } else {
      for (const k of Object.keys(storage)) {
        if (k.startsWith(prefix)) out.push(k);
      }
    }
  } catch {}
  return out;
}

function safeSetItem(storage, key, rawValue, evictPrefix = V4_CROP_PREFIX) {
  const mem = memFor(storage);
  if (!storage) {
    mem.set(key, { value: rawValue, newer: true });
    return false;
  }
  try {
    storage.setItem(key, rawValue);
    mem.set(key, { value: rawValue, newer: false });
    return true;
  } catch {
    // Evict cached crop images under our own `pr-v4-ui:crop:*` namespace first; never touch app data.
    const cropKeys = listPrefixedKeys(storage, evictPrefix).filter(k => k !== key);
    for (const victim of cropKeys) {
      try { storage.removeItem(victim); } catch {}
      try {
        storage.setItem(key, rawValue);
        mem.set(key, { value: rawValue, newer: false });
        return true;
      } catch {}
    }
    // Quota remained full: mark session memory as newer than stale storage value (fixes P2-1).
    mem.set(key, { value: rawValue, newer: true });
    return false;
  }
}

function safeGetItem(storage, key) {
  const mem = memFor(storage);
  const memEntry = mem.get(key);
  if (memEntry && memEntry.newer) return memEntry.value;
  if (storage) {
    try {
      const v = storage.getItem(key);
      if (v !== null && v !== undefined) return v;
    } catch {}
  }
  return memEntry ? memEntry.value : null;
}

function safeRemoveItem(storage, key) {
  memFor(storage).delete(key);
  if (!storage) return;
  try { storage.removeItem(key); } catch {}
}

export function clearAllV4UiState(options = {}) {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  memFor(storage).clear();
  for (const k of listPrefixedKeys(storage, V4_STORAGE_PREFIX)) {
    try { storage.removeItem(k); } catch {}
  }
}

// ---------- V4 UI Preferences ----------
const DEFAULT_PREFS = {
  boardMode: 'kanban',       // 'kanban' | 'list'
  knowledgeMode: 'matrix',   // 'matrix' | 'stream'
  filmstripOpen: false,
  splitPaperId: null,
  splitPage: 1,
};

export function readV4Prefs(options = {}) {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  try {
    const raw = safeGetItem(storage, V4_PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_PREFS };
    return {
      boardMode: parsed.boardMode === 'list' ? 'list' : 'kanban',
      knowledgeMode: parsed.knowledgeMode === 'stream' ? 'stream' : 'matrix',
      filmstripOpen: !!parsed.filmstripOpen,
      splitPaperId: parsed.splitPaperId ? String(parsed.splitPaperId) : null,
      splitPage: Math.max(1, Number(parsed.splitPage) || 1),
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function writeV4Prefs(patch, options = {}) {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  const next = { ...readV4Prefs({ storage }), ...(patch || {}) };
  safeSetItem(storage, V4_PREFS_KEY, JSON.stringify(next));
  return next;
}

// ---------- PiP Geometry, Clamping, Magnetic Snapping & Serialization ----------
export function normalizeCropRect(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Math.max(0, Math.min(1, Number(raw.x) || 0));
  const y = Math.max(0, Math.min(1, Number(raw.y) || 0));
  const w = Math.max(0, Math.min(1 - x, Number(raw.w) || 0));
  const h = Math.max(0, Math.min(1 - y, Number(raw.h) || 0));
  if (w < 0.015 || h < 0.015) return null;
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    w: Number(w.toFixed(4)),
    h: Number(h.toFixed(4)),
  };
}

export function clampAndSnapPipRect(rect, viewport = { width: 1440, height: 900 }, opts = {}) {
  const vw = Math.max(320, Number(viewport?.width) || 1440);
  const vh = Math.max(400, Number(viewport?.height) || 900);
  const narrow = vw <= 720;
  const pad = opts.pad ?? 12;
  const leftSafe = opts.leftSafe ?? (narrow ? pad : 64);
  const topSafe = opts.topSafe ?? 64;
  const bottomSafe = opts.bottomSafe ?? (narrow ? 62 : 14);
  const snap = opts.snapThreshold ?? 18;
  const collapsed = !!rect?.collapsed;

  const minW = Math.min(236, vw - pad * 2);
  const maxW = Math.max(minW, Math.min(720, vw - pad * 2));
  const minH = 148;
  const maxH = Math.max(minH, Math.min(680, vh - topSafe - bottomSafe));

  const w = Math.round(Math.max(minW, Math.min(maxW, Number(rect?.w) || 340)));
  const h = Math.round(Math.max(minH, Math.min(maxH, Number(rect?.h) || 248)));
  const effH = collapsed ? 40 : h;

  const minX = pad;
  const maxX = Math.max(minX, vw - w - pad);
  const minY = pad;
  const maxY = Math.max(minY, vh - effH - bottomSafe);

  let x = Math.round(Math.max(minX, Math.min(maxX, Number.isFinite(Number(rect?.x)) ? Number(rect.x) : maxX)));
  let y = Math.round(Math.max(minY, Math.min(maxY, Number.isFinite(Number(rect?.y)) ? Number(rect.y) : topSafe + 8)));

  let snappedX = null;
  let snappedY = null;

  if (opts.snap !== false) {
    if (Math.abs(x - leftSafe) <= snap && leftSafe <= maxX) {
      x = leftSafe;
      snappedX = 'left';
    } else if (Math.abs(x - maxX) <= snap) {
      x = maxX;
      snappedX = 'right';
    }
    if (Math.abs(y - topSafe) <= snap && topSafe <= maxY) {
      y = topSafe;
      snappedY = 'top';
    } else if (Math.abs(y - maxY) <= snap) {
      y = maxY;
      snappedY = 'bottom';
    }
  }

  return { x, y, w, h, collapsed, snappedX, snappedY };
}

export function defaultSpawnPipRect(existingCards = [], viewport = { width: 1440, height: 900 }, kind = 'crop', opts = {}) {
  const vw = Math.max(320, Number(viewport?.width) || 1440);
  const vh = Math.max(400, Number(viewport?.height) || 900);
  const narrow = vw <= 720;
  const pad = 12;
  const baseLeftSafe = narrow ? pad : 64;
  const leftBound = Math.max(baseLeftSafe, Math.round(Number(opts.leftInset) || 0));
  const rightBound = Math.min(vw - pad, vw - Math.max(0, Math.round(Number(opts.rightInset) || 0)));
  const topBase = Math.max(76, Math.round(Number(opts.topInset) || 76));

  const prefW = kind === 'review' ? 368 : kind === 'note' ? 360 : 372;
  const h = kind === 'review' ? 310 : kind === 'note' ? 228 : 248;
  const idx = existingCards.length % MAX_PIP_CARDS;
  const colShift = Math.floor(idx / 2) * 32;
  const rowSlot = idx % 2;

  const availW = rightBound - leftBound;
  let w;
  let x;
  if (availW >= 240) {
    w = Math.min(prefW, availW);
    x = Math.max(leftBound, rightBound - w - 8 - colShift);
  } else {
    w = Math.min(vw - 28, prefW);
    x = Math.max(14, vw - w - 20 - colShift);
  }
  const y = Math.min(Math.max(topBase, vh - h - 20), topBase + rowSlot * 262);
  return clampAndSnapPipRect({ x, y, w, h, collapsed: false }, viewport, { snap: false });
}

export function readPipCards(options = {}) {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  try {
    const raw = safeGetItem(storage, V4_PIPS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(c => c && typeof c.id === 'string' && typeof c.paperId === 'string')
      .slice(0, MAX_PIP_CARDS)
      .map(c => ({
        id: c.id,
        kind: ['crop', 'page', 'note', 'review'].includes(c.kind) ? c.kind : 'crop',
        paperId: c.paperId,
        paperTitle: String(c.paperTitle || ''),
        title: String(c.title || '画中画钉卡'),
        page: c.page ? Math.max(1, Number(c.page) || 1) : null,
        rect: c.rect ? normalizeCropRect(c.rect) : null,
        noteId: c.noteId ? String(c.noteId) : null,
        quote: String(c.quote || ''),
        caption: String(c.caption || ''),
        autoCaption: String(c.autoCaption ?? ''),
        userEditedCaption: !!c.userEditedCaption,
        x: Number(c.x) || 960,
        y: Number(c.y) || 76,
        w: Number(c.w) || 356,
        h: Number(c.h) || 248,
        collapsed: !!c.collapsed,
        createdAt: String(c.createdAt || ''),
        imageDataUrl: safeGetItem(storage, V4_CROP_PREFIX + c.id) || '',
      }));
  } catch {
    return [];
  }
}

export function writePipCards(cards, options = {}) {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  const clean = (Array.isArray(cards) ? cards : []).slice(0, MAX_PIP_CARDS);
  const keepIds = new Set(clean.map(c => c.id));

  // Prune orphaned crop entries across both storage and memory fallback
  const allCropKeys = new Set([
    ...listPrefixedKeys(storage, V4_CROP_PREFIX),
    ...[...memFor(storage).keys()].filter(k => k.startsWith(V4_CROP_PREFIX)),
  ]);
  for (const k of allCropKeys) {
    const id = k.slice(V4_CROP_PREFIX.length);
    if (!keepIds.has(id)) safeRemoveItem(storage, k);
  }

  if (!clean.length) {
    safeRemoveItem(storage, V4_PIPS_KEY);
    return clean;
  }

  const metaOnly = clean.map(c => {
    const { imageDataUrl, ...rest } = c;
    if (imageDataUrl) safeSetItem(storage, V4_CROP_PREFIX + c.id, imageDataUrl);
    return rest;
  });
  safeSetItem(storage, V4_PIPS_KEY, JSON.stringify(metaOnly));
  return clean;
}

export function hasPersistedPipArtifacts(options = {}) {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  if (safeGetItem(storage, V4_PIPS_KEY)) return true;
  if (listPrefixedKeys(storage, V4_CROP_PREFIX).length > 0) return true;
  for (const k of memFor(storage).keys()) {
    if (k === V4_PIPS_KEY || k.startsWith(V4_CROP_PREFIX)) return true;
  }
  return false;
}

export function removePipStateForPaper(paperId, options = {}) {
  if (!paperId) return [];
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  const current = readPipCards({ storage });
  const survivors = current.filter(c => c.paperId !== paperId);
  writePipCards(survivors, { storage });

  // Remove any pending PiP note draft keys belonging to this paper
  const draftKeys = new Set([
    ...listPrefixedKeys(storage, V4_NOTE_DRAFT_PREFIX),
    ...[...memFor(storage).keys()].filter(k => k.startsWith(V4_NOTE_DRAFT_PREFIX)),
  ]);
  for (const k of draftKeys) {
    try {
      const raw = safeGetItem(storage, k);
      const parsed = raw ? JSON.parse(raw) : null;
      if (!parsed || parsed.paperId === paperId) safeRemoveItem(storage, k);
    } catch {
      safeRemoveItem(storage, k);
    }
  }

  const prefs = readV4Prefs({ storage });
  if (prefs.splitPaperId === paperId) {
    writeV4Prefs({ splitPaperId: null, splitPage: 1 }, { storage });
  }
  return survivors;
}

// Lightweight synchronous PiP note draft helpers (under `pr-v4-ui:note-draft:<noteId>`)
export function writePipNoteDraftRecord(noteId, record, options = {}) {
  if (!noteId) return false;
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  const key = V4_NOTE_DRAFT_PREFIX + noteId;
  if (!record) {
    safeRemoveItem(storage, key);
    return true;
  }
  return safeSetItem(storage, key, JSON.stringify(record));
}

export function readAllPipNoteDraftRecords(options = {}) {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  const keys = listPrefixedKeys(storage, V4_NOTE_DRAFT_PREFIX);
  const out = [];
  for (const k of keys) {
    try {
      const raw = storage?.getItem(k);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.noteId === 'string') out.push({ key: k, ...parsed });
    } catch {}
  }
  return out;
}

export function removePipNoteDraftRecord(noteId, options = {}) {
  if (!noteId) return;
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  safeRemoveItem(storage, V4_NOTE_DRAFT_PREFIX + noteId);
}

export function upsertPipCard(existing, incoming, viewport = { width: 1440, height: 900 }, options = {}) {
  const list = Array.isArray(existing) ? [...existing] : [];
  const vw = Math.max(320, Number(viewport?.width) || 1440);
  const leftBound = Math.max(vw <= 720 ? 12 : 64, Math.round(Number(options.leftInset) || 0));
  const rightBound = Math.min(vw - 12, vw - Math.max(0, Math.round(Number(options.rightInset) || 0)));

  // Deduplicate identical note/review/page pins so re-pinning focuses & expands instead of duplicating
  const matchIdx = list.findIndex(c => {
    if (c.paperId !== incoming.paperId || c.kind !== incoming.kind) return false;
    if (c.kind === 'review') return true;
    if (c.kind === 'note' && c.noteId && c.noteId === incoming.noteId) return true;
    if (c.kind === 'page' && c.page === incoming.page) return true;
    return false;
  });

  let evicted = null;
  if (matchIdx >= 0) {
    const prev = list[matchIdx];
    const hasCustomCaption = Boolean(
      prev.userEditedCaption
      || (prev.caption && prev.caption !== String(prev.autoCaption ?? '')),
    );
    const preservedCaption = hasCustomCaption
      ? prev.caption
      : (incoming.caption !== undefined ? incoming.caption : prev.caption);
    const preservedTitle = (hasCustomCaption && prev.kind === 'crop' && prev.caption)
      ? prev.title
      : (incoming.title || prev.title);

    let nextX = prev.x;
    let nextY = prev.y;
    let nextW = prev.w;
    // If re-pinning while a side drawer occludes the existing card's x range, nudge into the visible safe area
    if ((options.leftInset || options.rightInset) && rightBound - leftBound >= 240) {
      if (nextW > rightBound - leftBound) nextW = rightBound - leftBound;
      if (nextX + nextW > rightBound) nextX = Math.max(leftBound, rightBound - nextW - 8);
      if (nextX < leftBound) nextX = leftBound;
    }
    if (options.topInset && nextY < options.topInset) {
      nextY = Math.min(Math.max(12, (Number(viewport?.height) || 900) - prev.h - 20), Math.round(options.topInset));
    }

    const updated = {
      ...prev,
      ...incoming,
      id: prev.id,
      title: preservedTitle,
      caption: String(preservedCaption || ''),
      autoCaption: prev.autoCaption !== undefined && prev.autoCaption !== ''
        ? String(prev.autoCaption)
        : String(incoming.autoCaption ?? incoming.caption ?? ''),
      userEditedCaption: hasCustomCaption || !!incoming.userEditedCaption,
      imageDataUrl: incoming.imageDataUrl || prev.imageDataUrl || '',
      x: nextX,
      y: nextY,
      w: nextW,
      h: prev.h,
      collapsed: false,
    };
    list.splice(matchIdx, 1);
    list.push(updated);
  } else {
    if (list.length >= MAX_PIP_CARDS) {
      const collapsedIdx = list.findIndex(c => c.collapsed);
      const dropIdx = collapsedIdx >= 0 ? collapsedIdx : 0;
      evicted = list.splice(dropIdx, 1)[0];
    }
    const geom = (Number.isFinite(incoming.x) && Number.isFinite(incoming.y))
      ? clampAndSnapPipRect(incoming, viewport, { snap: false })
      : defaultSpawnPipRect(list, viewport, incoming.kind, options);
    const initCaption = String(incoming.caption || '');
    list.push({
      id: incoming.id || ('pip-' + Math.random().toString(36).slice(2, 9) + Date.now().toString(36)),
      kind: incoming.kind || 'crop',
      paperId: incoming.paperId,
      paperTitle: incoming.paperTitle || '',
      title: incoming.title || '画中画钉卡',
      page: incoming.page || null,
      rect: incoming.rect ? normalizeCropRect(incoming.rect) : null,
      noteId: incoming.noteId || null,
      quote: incoming.quote || '',
      caption: initCaption,
      autoCaption: incoming.autoCaption !== undefined ? String(incoming.autoCaption || '') : initCaption,
      userEditedCaption: !!incoming.userEditedCaption,
      createdAt: incoming.createdAt || new Date().toISOString(),
      imageDataUrl: incoming.imageDataUrl || '',
      ...geom,
    });
  }
  writePipCards(list, options);
  return { cards: list, active: list[list.length - 1], evicted };
}

// ---------- Stage Kanban Mapping ----------
export const KANBAN_STAGES = [
  { id: 'inbox', code: 'INBOX', label: '待初筛', statuses: ['inbox'], defaultStatus: 'inbox' },
  { id: 'reading', code: 'DEEP READING', label: '精读中', statuses: ['reading', 'parked'], defaultStatus: 'reading' },
  { id: 'synthesized', code: 'SYNTHESIZED', label: '已归档沉淀', statuses: ['read', 'reviewed', 'archived'], defaultStatus: 'reviewed' },
];

export function stageOfStatus(status) {
  if (status === 'inbox') return 'inbox';
  if (status === 'reading' || status === 'parked') return 'reading';
  if (status === 'read' || status === 'reviewed' || status === 'archived') return 'synthesized';
  return 'inbox';
}

export function statusForStageDrop(stageId, currentStatus = 'inbox', hasReview = false) {
  if (stageId === 'inbox') return 'inbox';
  if (stageId === 'reading') return 'reading';
  if (stageId === 'synthesized') {
    if (['read', 'reviewed', 'archived'].includes(currentStatus)) return currentStatus;
    return hasReview ? 'reviewed' : 'read';
  }
  return currentStatus;
}

export function groupPapersByStage(entries = []) {
  const lanes = { inbox: [], reading: [], synthesized: [] };
  for (const row of entries) {
    const stage = stageOfStatus(row.paper?.status);
    lanes[stage].push(row);
  }
  return lanes;
}

// Short academic citation pill label like `Chen '26 · Action Chunking`
export function shortPaperChipLabel(paper, maxTitle = 22) {
  if (!paper) return '未命名论文';
  const rawAuthors = String(paper.authors || '').trim();
  const firstAuthor = rawAuthors
    ? rawAuthors.split(/[,;，；&]|and\s+/i)[0].trim().split(/\s+/).at(-1) || ''
    : '';
  const yr = String(paper.year || '').trim();
  const shortYr = firstAuthor && /^\d{4}$/.test(yr) ? `'${yr.slice(2)}` : '';
  const prefix = [firstAuthor, shortYr].filter(Boolean).join(' ');
  const cleanTitle = compactPaperTitle(paper.title || '未命名论文', prefix ? maxTitle : maxTitle + 8);
  return prefix ? `${prefix} · ${cleanTitle}` : cleanTitle;
}

// ---------- Raycast-Grade ⌘K Cross-Source Command & Deep-Hit Index ----------
const norm = v => String(v || '').normalize('NFKC').toLowerCase().trim();

function scoreFields(terms, primary, secondary = '') {
  if (!terms.length) return 1;
  const p = norm(primary);
  const s = norm(secondary);
  const combined = p + ' ' + s;
  let score = 0;
  for (const t of terms) {
    if (!combined.includes(t)) return 0;
    if (p.startsWith(t)) score += 12;
    else if (p.includes(t)) score += 7;
    else score += 3;
  }
  const fullPhrase = terms.join(' ');
  if (terms.length > 1 && p.includes(fullPhrase)) score += 15;
  else if (terms.length > 1 && combined.includes(fullPhrase)) score += 8;
  return score;
}

export function highlightTokens(text, query, maxLen = 220) {
  const src = String(text || '').replace(/\s+/g, ' ').trim();
  if (!src) return [];
  const terms = norm(query).split(/\s+/).filter(Boolean);
  let clipped = src;
  if (src.length > maxLen) {
    const lower = norm(src);
    const firstHit = terms.length ? Math.max(0, ...terms.map(t => lower.indexOf(t)).filter(i => i >= 0), 0) : 0;
    const start = Math.max(0, firstHit - 48);
    clipped = (start > 0 ? '…' : '') + src.slice(start, start + maxLen).trim() + (start + maxLen < src.length ? '…' : '');
  }
  if (!terms.length) return [{ text: clipped, match: false }];
  const escaped = terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length);
  const re = new RegExp(`(${escaped.join('|')})`, 'ig');
  const out = [];
  let last = 0;
  for (const m of clipped.matchAll(re)) {
    if (m.index > last) out.push({ text: clipped.slice(last, m.index), match: false });
    out.push({ text: m[0], match: true });
    last = m.index + m[0].length;
  }
  if (last < clipped.length) out.push({ text: clipped.slice(last), match: false });
  return out.length ? out : [{ text: clipped, match: false }];
}

export function searchCommandIndex(state, query = '', context = {}) {
  const terms = norm(query).split(/\s+/).filter(Boolean);
  const papers = state?.papers || [];
  const paperMap = new Map(papers.map(p => [p.id, p]));
  const currentPaperId = context.currentPaperId || state?.current?.paperId || papers[0]?.id || null;
  const currentPaper = currentPaperId ? paperMap.get(currentPaperId) : null;

  const baseActions = [
    {
      id: 'act:import-pdf',
      group: 'actions',
      actionId: 'import-pdf',
      title: '导入本地 PDF 文献',
      subtitle: '自动计算 SHA-256 去重并提取题录',
      shortcut: '⌘O',
      keywords: 'import pdf 导入 上传 本地 文献 文件',
    },
    {
      id: 'act:import-id',
      group: 'actions',
      actionId: 'import-id',
      title: '通过 arXiv / DOI 编号导入',
      subtitle: '自动拉取作者、年份、摘要与 arXiv PDF',
      shortcut: 'DOI',
      keywords: 'arxiv doi 编号 链接 抓取',
    },
    {
      id: 'act:pip-crop',
      group: 'actions',
      actionId: 'pip-crop',
      title: currentPaper ? `开启框选钉图 · ${shortPaperChipLabel(currentPaper, 18)}` : '开启框选钉图（Region Crop-to-PiP）',
      subtitle: '在 PDF 页面拖拽框选图表、表格或公式，生成自由悬浮画中画钉卡',
      shortcut: 'P',
      paperId: currentPaper?.id || null,
      keywords: 'pip crop pin 框选 钉图 画中画 悬浮 图表 公式 小窗',
    },
    {
      id: 'act:split-view',
      group: 'actions',
      actionId: 'split-view',
      title: '开启 / 切换双纸无框并排分屏（Split View）',
      subtitle: '左滚正文推导 + 右锁图表页或并排核对另一篇论文',
      shortcut: '⌘⇧S',
      paperId: currentPaper?.id || null,
      keywords: 'split dual 双屏 分屏 并排 对照 双纸',
    },
    {
      id: 'act:view-kanban',
      group: 'actions',
      actionId: 'view-kanban',
      title: '切换到阅读流阶段看板墙',
      subtitle: '待初筛 / 精读中 / 已归档沉淀 三泳道拖拽流转与空格速览',
      shortcut: 'G B',
      keywords: 'kanban board library 看板 泳道 论文库 阶段',
    },
    {
      id: 'act:view-list',
      group: 'actions',
      actionId: 'view-list',
      title: '切换到极简高密度文献列表',
      subtitle: '适合百篇大库快速检索与批量浏览',
      shortcut: 'G L',
      keywords: 'list table 列表 高密度 论文库',
    },
    {
      id: 'act:view-matrix',
      group: 'actions',
      actionId: 'view-matrix',
      title: '打开专题多篇横向对比矩阵 & 术语库',
      subtitle: '无竖线对比各篇核心问题、方法机制、局限与原文页码锚点',
      shortcut: 'G M',
      keywords: 'matrix knowledge synthesis 对比 矩阵 专题 知识 术语 生词',
    },
    {
      id: 'act:toggle-theme',
      group: 'actions',
      actionId: 'toggle-theme',
      title: `切换明暗主题（当前：${state?.settings?.theme === 'dark' ? '深色夜读' : '浅色棉纸'}）`,
      subtitle: '立即切换全站深色 / 浅色高对比度视觉主题',
      shortcut: '⌘⇧L',
      keywords: 'theme dark light 主题 深色 浅色 夜间 护眼 明暗',
    },
    {
      id: 'act:backup-settings',
      group: 'actions',
      actionId: 'backup-settings',
      title: '导出 / 恢复备份与存储设置',
      subtitle: 'IndexedDB v4 无损 JSON 备份导出、恢复与 AI 密钥配置',
      shortcut: '⌘,',
      keywords: 'backup export restore settings 备份 导出 恢复 设置 存储 key',
    },
  ];

  // Match papers
  const matchedPapers = [];
  for (const p of papers) {
    const rev = state?.reviews?.[p.id];
    const pNotes = (state?.notes || []).filter(n => n.paperId === p.id);
    const pUnclear = (state?.events || []).filter(e => e.paperId === p.id && e.feedback === 'unclear').length;
    const openQ = pNotes.filter(n => n.type === 'question' && !n.resolved).length + pUnclear;
    const sc = scoreFields(
      terms,
      `${p.title} ${p.authors} ${p.year} ${p.venue} ${(p.tags || []).join(' ')}`,
      `${p.category} ${p.abstract || ''} ${p.doi || ''} ${p.arxivId || ''}`,
    );
    if (!sc) continue;
    const page = p.hasPdf ? (p.readerPos?.page || 1) : null;
    matchedPapers.push({
      id: 'paper:' + p.id,
      group: 'papers',
      kind: 'paper',
      score: sc + (p.lastOpenedAt ? 2 : 0),
      paperId: p.id,
      paper: p,
      page,
      title: p.title || '未命名论文',
      shortLabel: shortPaperChipLabel(p, 24),
      subtitle: [p.venue || p.category, p.year, p.authors].filter(Boolean).join(' · ') || PAPER_STATUS[p.status],
      snippet: rev?.human?.summary || p.abstract || p.excerptText?.slice(0, 220) || '点击直达沉浸阅读器，或按 Tab 钉为悬浮复盘卡',
      noteCount: pNotes.length,
      openQuestions: openQ,
      statusLabel: PAPER_STATUS[p.status] || p.status,
      href: paperJumpHref(p.id, page ? { page } : null),
    });
  }
  matchedPapers.sort((a, b) => b.score - a.score || (b.paper.lastOpenedAt || '').localeCompare(a.paper.lastOpenedAt || ''));

  // Match deep hits: notes (highlights/comments/questions), unclear AI events, reviews, knowledge terms
  const deepHits = [];

  for (const n of (state?.notes || [])) {
    const p = paperMap.get(n.paperId);
    if (!p) continue;
    const kindLabel = n.type === 'question' ? (n.resolved ? '已解疑问' : '待解疑问') : n.type === 'comment' ? '随笔批注' : '原文高亮';
    const sc = scoreFields(terms, `${n.text || ''} ${n.quote || ''}`, `${p.title} ${p.authors} ${kindLabel}`);
    if (!sc) continue;
    const page = n.anchor?.page || 1;
    deepHits.push({
      id: 'note:' + n.id,
      group: 'hits',
      kind: n.type === 'question' ? 'question' : n.type === 'comment' ? 'comment' : 'highlight',
      badge: kindLabel,
      score: sc + (n.type === 'question' && !n.resolved ? 3 : 1),
      paperId: p.id,
      paper: p,
      note: n,
      noteId: n.id,
      page,
      anchor: n.anchor || null,
      title: `${shortPaperChipLabel(p, 20)}${n.anchor?.page ? ` · [P.${String(page).padStart(2, '0')}]` : ''}`,
      subtitle: n.text || n.quote || kindLabel,
      quote: n.quote || '',
      snippet: n.text ? `${n.text}${n.quote ? ' — “' + n.quote + '”' : ''}` : n.quote,
      href: paperJumpHref(p.id, { noteId: n.id }),
    });
  }

  for (const e of (state?.events || [])) {
    if (e.feedback !== 'unclear') continue;
    const p = paperMap.get(e.paperId);
    if (!p) continue;
    const qText = e.question || '';
    const quoteText = e.quote || '';
    const respText = e.response || '';
    const sc = scoreFields(
      terms,
      `${qText} ${quoteText}`,
      `${respText} ${p.title} ${p.authors} 待解疑问 仍不理解`,
    );
    if (!sc) continue;
    const page = e.anchor?.page || p.readerPos?.page || 1;
    deepHits.push({
      id: 'event:' + e.id,
      group: 'hits',
      kind: 'question',
      badge: '仍不理解 · 待解',
      score: sc + 3,
      paperId: p.id,
      paper: p,
      event: e,
      eventId: e.id,
      page,
      anchor: e.anchor || null,
      title: `${shortPaperChipLabel(p, 20)}${e.anchor?.page ? ` · [P.${String(page).padStart(2, '0')}]` : ''}`,
      subtitle: qText || quoteText || '标记为「仍不理解」的 AI 讨论',
      quote: quoteText,
      snippet: qText ? `${qText}${quoteText ? ' — “' + quoteText + '”' : ''}` : (quoteText || respText.slice(0, 220)),
      href: paperJumpHref(p.id, { eventId: e.id }),
    });
  }

  for (const [paperId, r] of Object.entries(state?.reviews || {})) {
    const p = paperMap.get(paperId);
    if (!p || !r?.human) continue;
    const text = [r.human.summary, r.human.takeaways, r.human.gaps].filter(Boolean).join(' · ');
    if (!text) continue;
    const sc = scoreFields(terms, text, `${p.title} ${p.authors} 复盘 总结 收获`);
    if (!sc) continue;
    const page = p.readerPos?.page || 1;
    deepHits.push({
      id: 'review:' + paperId,
      group: 'hits',
      kind: 'review',
      badge: '精读复盘',
      score: sc + 2,
      paperId: p.id,
      paper: p,
      review: r,
      page,
      title: `${shortPaperChipLabel(p, 20)} · 精读复盘`,
      subtitle: r.human.summary || r.human.takeaways || r.human.gaps,
      quote: r.human.takeaways || '',
      snippet: text,
      href: paperJumpHref(p.id, { page }),
    });
  }

  for (const k of (state?.knowledge || [])) {
    const p = paperMap.get(k.paperId);
    const ctxSentence = k.contexts?.[0]?.sentence || k.sourceQuote || '';
    const page = k.contexts?.[0]?.page || null;
    const sc = scoreFields(terms, `${k.term} ${k.meaning}`, `${k.note} ${k.example} ${ctxSentence} ${p?.title || ''}`);
    if (!sc) continue;
    deepHits.push({
      id: 'term:' + k.id,
      group: 'hits',
      kind: 'term',
      badge: KIND_LABELS[k.kind] || '术语',
      score: sc + 2,
      paperId: p?.id || null,
      paper: p || null,
      knowledge: k,
      page: page || (p?.readerPos?.page || 1),
      anchor: k.contexts?.[0]?.anchor || null,
      title: `${k.term}${p ? ` · ${shortPaperChipLabel(p, 16)}` : ''}${page ? ` [P.${String(page).padStart(2, '0')}]` : ''}`,
      subtitle: k.meaning || k.note || ctxSentence || '知识词条',
      quote: ctxSentence,
      snippet: [k.meaning, k.note, ctxSentence].filter(Boolean).join(' — '),
      href: p ? paperJumpHref(p.id, k.contexts?.[0]?.anchor ? { knowledgeId: k.id } : page ? { page } : null) : '#/knowledge',
    });
  }

  deepHits.sort((a, b) => b.score - a.score);

  // Match actions + synthesize dynamic dual-paper split comparison action when >=2 distinct papers hit!
  const matchedActions = [];
  const distinctHitPaperIds = [...new Set([...deepHits.map(h => h.paperId), ...matchedPapers.map(p => p.paperId)].filter(Boolean))];
  if (terms.length && distinctHitPaperIds.length >= 2) {
    const pA = paperMap.get(distinctHitPaperIds[0]);
    const pB = paperMap.get(distinctHitPaperIds[1]);
    const hitA = deepHits.find(h => h.paperId === pA.id);
    const hitB = deepHits.find(h => h.paperId === pB.id);
    if (pA && pB) {
      matchedActions.push({
        id: `act:pair:${pA.id}:${pB.id}`,
        group: 'actions',
        actionId: 'open-split-pair',
        leftPaperId: pA.id,
        leftPage: hitA?.page || pA.readerPos?.page || 1,
        rightPaperId: pB.id,
        rightPage: hitB?.page || pB.readerPos?.page || 1,
        paperId: pA.id,
        paper: pA,
        page: hitA?.page || pA.readerPos?.page || 1,
        title: `并排打开：${shortPaperChipLabel(pA, 15)} (P.${String(hitA?.page || 1).padStart(2, '0')}) 与 ${shortPaperChipLabel(pB, 15)} (P.${String(hitB?.page || 1).padStart(2, '0')})`,
        subtitle: '直接组装双纸无框分屏，同屏对照两篇文献的命中段落与图表',
        snippet: [hitA?.snippet, hitB?.snippet].filter(Boolean).join('\n\n') || `${pA.title} ⇄ ${pB.title}`,
        shortcut: '↵',
        score: 999,
      });
    }
  }

  for (const act of baseActions) {
    const sc = terms.length ? scoreFields(terms, act.title, `${act.subtitle} ${act.keywords}`) : 1;
    if (!sc) continue;
    matchedActions.push({ ...act, score: sc });
  }

  const limitedActions = terms.length ? matchedActions.slice(0, 4) : matchedActions.slice(0, 5);
  const limitedPapers = matchedPapers.slice(0, terms.length ? 8 : 5);
  const limitedHits = deepHits.slice(0, terms.length ? 14 : 6);

  // When a query is entered and deep hits or papers exist, put dynamic pair action first, then top hits/papers so preview immediately shows matched literature!
  let items;
  if (terms.length && (limitedHits.length || limitedPapers.length)) {
    const dynPair = limitedActions.filter(a => a.actionId === 'open-split-pair');
    const regularActs = limitedActions.filter(a => a.actionId !== 'open-split-pair');
    items = [...dynPair, ...limitedHits, ...limitedPapers, ...regularActs];
  } else {
    items = [...limitedActions, ...limitedPapers, ...limitedHits];
  }

  return {
    items,
    counts: {
      papers: matchedPapers.length,
      hits: deepHits.length,
      actions: matchedActions.length,
      total: matchedPapers.length + deepHits.length + matchedActions.length,
    },
  };
}

// ---------- Borderless Multi-Paper Synthesis Matrix ----------
export function buildSynthesisMatrix(state, { q = '', category = '', stage = '' } = {}) {
  const terms = norm(q).split(/\s+/).filter(Boolean);
  const rows = [];
  for (const p of (state?.papers || [])) {
    if (category && p.category !== category) continue;
    const pStage = stageOfStatus(p.status);
    if (stage && pStage !== stage) continue;

    const rev = state?.reviews?.[p.id]?.human || { summary: '', takeaways: '', gaps: '' };
    const pNotes = (state?.notes || []).filter(n => n.paperId === p.id);
    const comments = pNotes.filter(n => n.type === 'comment' && n.text);
    const questions = pNotes.filter(n => n.type === 'question' && !n.resolved);
    const pTerms = (state?.knowledge || []).filter(k => k.paperId === p.id);

    const hay = norm([
      p.title, p.authors, p.year, p.venue, p.category, ...(p.tags || []),
      rev.summary, rev.takeaways, rev.gaps,
      ...pNotes.map(n => `${n.quote || ''} ${n.text || ''}`),
      ...pTerms.map(k => `${k.term} ${k.meaning}`),
    ].join(' '));
    if (terms.length && !terms.every(t => hay.includes(t))) continue;

    const pages = [...new Set(
      pNotes
        .map(n => n.anchor?.page)
        .concat(pTerms.flatMap(k => (k.contexts || []).map(c => c.page)))
        .filter(n => Number.isInteger(n) && n >= 1),
    )].sort((a, b) => a - b);

    rows.push({
      paper: p,
      stage: pStage,
      shortLabel: shortPaperChipLabel(p, 26),
      problemSummary: rev.summary || p.abstract || (pNotes[0]?.quote ? `摘录：“${pNotes[0].quote}”` : ''),
      methodTakeaways: rev.takeaways || comments[0]?.text || '',
      gapsLimitations: rev.gaps || questions[0]?.text || '',
      hasExplicitReview: !!(rev.summary || rev.takeaways || rev.gaps),
      pages: pages.slice(0, 8),
      noteCount: pNotes.length,
      openQuestionCount: questions.length,
      termCount: pTerms.length,
    });
  }
  rows.sort((a, b) =>
    Number(b.hasExplicitReview) - Number(a.hasExplicitReview)
    || (b.paper.lastOpenedAt || '').localeCompare(a.paper.lastOpenedAt || '')
    || (b.paper.createdAt || '').localeCompare(a.paper.createdAt || ''),
  );
  return rows;
}
