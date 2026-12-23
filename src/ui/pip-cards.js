// ④ 画中画（PiP）自由拖拽缩放磁吸悬浮钉卡层（Region Crop-to-PiP / Whole-Page Pin / Note Sticky / Review Sticky）
// Pointer Events 60fps 自由拖拽 + 视口边界磁吸防拖丢 + 右下角无级缩放 + 迷你胶囊折叠 + 一键跳回原页锚点 + 随笔与复盘防丢稿自动保存。

import { store, reviewFor } from '../state/store.js';
import { $, $$, html, render, toast, debounce, fmtDateTime } from './dom.js';
import {
  readPipCards,
  writePipCards,
  hasPersistedPipArtifacts,
  upsertPipCard,
  removePipStateForPaper,
  writePipNoteDraftRecord,
  readAllPipNoteDraftRecords,
  removePipNoteDraftRecord,
  clampAndSnapPipRect,
  shortPaperChipLabel,
} from './v4-state.js';
import {
  QUOTA_WARNING,
  stageReviewDraftField,
  markReviewDraftInFlight,
  acknowledgeReviewDraft,
  clearUnprotectedReviewDraft,
  createImmediateSingleFlightCommitter,
  registerReviewEditorFlusher,
} from './review-draft.js';

let cards = [];
let hooks = {
  onJumpToAnchor: null,
  onOpenSplit: null,
  onNotesMutated: null,
  getPdfForPaper: null,
  onDismissOccludingSheet: null,
};
let initialized = false;
let zCounter = 10;
let pipHydrateSeq = 0;
const zOrders = new Map();

// Active per-card controllers keyed by cardId: { paperId, flush, cancel, dispose }
const activeCardControllers = new Map();
// Unconfirmed note edits keyed by noteId: { cardId, paperId, noteId, text, base, inFlight, seq }
const pendingNoteBuffers = new Map();

function viewport() {
  return { width: window.innerWidth || 1440, height: window.innerHeight || 900 };
}

function getCardById(cardId) {
  return cards.find(c => c.id === cardId) || null;
}

function isVisibleBox(el) {
  if (!el || el.hidden) return null;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return null;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  return r;
}

function computeVisibleDrawerInsets() {
  const vw = window.innerWidth || 1440;
  const vh = window.innerHeight || 900;
  let leftInset = vw <= 720 ? 12 : 64;
  let rightInset = 14;
  let topInset = 76;

  for (const sel of ['#outlinePanel', '#searchPanel']) {
    const r = isVisibleBox($(sel));
    if (r && r.left < vw * 0.5 && r.right < vw - 220) {
      leftInset = Math.max(leftInset, Math.ceil(r.right + 14));
    }
  }

  for (const sel of ['#assistant', '#quickInspector', '#matrixVerifyDrawer']) {
    const r = isVisibleBox($(sel));
    if (r && r.right > vw * 0.5) {
      const neededRight = Math.ceil(vw - r.left + 14);
      if (vw - neededRight - leftInset >= 240) {
        rightInset = Math.max(rightInset, neededRight);
      } else {
        hooks.onDismissOccludingSheet?.();
      }
    }
  }

  const trayRect = isVisibleBox($('#filmstripTray'));
  const islandRect = isVisibleBox($('#dynamicIsland'));
  if (trayRect && islandRect && islandRect.bottom + 10 < vh - 220) {
    topInset = Math.max(topInset, Math.ceil(islandRect.bottom + 10));
  }

  return { leftInset, rightInset, topInset };
}

function flushCardController(cardId, disposeAfter = false) {
  const ctrl = activeCardControllers.get(cardId);
  if (!ctrl) return;
  try { ctrl.flush?.(); } catch {}
  if (disposeAfter) {
    try { ctrl.dispose?.(); } catch {}
    activeCardControllers.delete(cardId);
  }
}

export function flushAllPipDrafts() {
  for (const ctrl of [...activeCardControllers.values()]) {
    try { ctrl.flush?.(); } catch {}
  }
  // Ensure any dirty note buffer whose DOM card was unmounted is still flushed to store
  for (const [noteId, buf] of [...pendingNoteBuffers.entries()]) {
    const target = store.state.notes?.find(n => n.id === noteId && n.paperId === buf.paperId);
    if (!target) {
      pendingNoteBuffers.delete(noteId);
      removePipNoteDraftRecord(noteId);
      continue;
    }
    if (target.text !== buf.text) {
      const snapSeq = buf.seq;
      const savedText = buf.text;
      target.text = savedText;
      if (target.type === 'highlight' && savedText.trim()) target.type = 'comment';
      if (!buf.inFlight.includes(savedText)) buf.inFlight = [...buf.inFlight, savedText].slice(-4);
      writePipNoteDraftRecord(noteId, {
        v: 1, paperId: buf.paperId, noteId, text: savedText, base: buf.base, inFlight: buf.inFlight,
        updatedAt: new Date().toISOString(),
      });
      const res = store.save();
      hooks.onNotesMutated?.();
      if (res?.ok && res.durable) {
        res.durable.then(() => {
          const cur = pendingNoteBuffers.get(noteId);
          if (cur && cur.seq <= snapSeq) {
            pendingNoteBuffers.delete(noteId);
            removePipNoteDraftRecord(noteId);
          }
        }).catch(() => {});
      }
    }
  }
}

function disposeAllCardControllers(flushFirst = true) {
  for (const [id, ctrl] of [...activeCardControllers.entries()]) {
    if (flushFirst) {
      try { ctrl.flush?.(); } catch {}
    } else {
      try { ctrl.cancel?.(); } catch {}
    }
    try { ctrl.dispose?.(); } catch {}
    activeCardControllers.delete(id);
  }
}

export function hasUnconfirmedPipNoteDrafts() {
  return pendingNoteBuffers.size > 0;
}

export async function reconcilePendingPipNoteDrafts(storeInstance, options = {}) {
  if (!storeInstance?.state) return 0;
  const drafts = readAllPipNoteDraftRecords(options);
  if (!drafts.length) return 0;
  const validPapers = new Set((storeInstance.state.papers || []).map(p => p.id));
  let applied = 0;
  for (const rec of drafts) {
    if (!rec.paperId || !validPapers.has(rec.paperId)) {
      removePipNoteDraftRecord(rec.noteId, options);
      continue;
    }
    const note = (storeInstance.state.notes || []).find(n => n.id === rec.noteId && n.paperId === rec.paperId);
    if (!note) {
      removePipNoteDraftRecord(rec.noteId, options);
      continue;
    }
    const draftText = String(rec.text ?? '');
    const curText = String(note.text ?? '');
    const baseText = rec.base !== undefined ? String(rec.base ?? '') : curText;
    const inFlight = Array.isArray(rec.inFlight) ? rec.inFlight : [];
    if (curText === draftText) {
      removePipNoteDraftRecord(rec.noteId, options);
      continue;
    }
    if (curText === baseText || inFlight.includes(curText)) {
      note.text = draftText;
      if (note.type === 'highlight' && draftText.trim()) note.type = 'comment';
      applied++;
    }
    removePipNoteDraftRecord(rec.noteId, options);
  }
  if (applied > 0) {
    const res = storeInstance.save();
    if (res?.ok && res.durable) await res.durable;
  }
  return applied;
}

export function purgePipCardsForPaper(paperId) {
  if (!paperId) return;
  pipHydrateSeq++;
  for (const [id, ctrl] of [...activeCardControllers.entries()]) {
    if (ctrl.paperId === paperId) {
      try { ctrl.cancel?.(); } catch {}
      try { ctrl.dispose?.(); } catch {}
      activeCardControllers.delete(id);
    }
  }
  for (const [noteId, buf] of [...pendingNoteBuffers.entries()]) {
    if (buf.paperId === paperId) {
      pendingNoteBuffers.delete(noteId);
      removePipNoteDraftRecord(noteId);
    }
  }
  for (const c of cards) {
    if (c.paperId === paperId) zOrders.delete(c.id);
  }
  cards = cards.filter(c => c.paperId !== paperId);
  removePipStateForPaper(paperId);
  writePipCards(cards);
  renderPipLayer();
  hooks.onNotesMutated?.();
}

export function initPipLayer(options = {}) {
  hooks = { ...hooks, ...options };
  if (!initialized) {
    initialized = true;
    cards = readPipCards().map(c => ({
      ...c,
      ...clampAndSnapPipRect(c, viewport(), { snap: false }),
    }));
    window.addEventListener('resize', debounce(() => {
      if (!cards.length) return;
      const vp = viewport();
      for (const c of cards) {
        Object.assign(c, clampAndSnapPipRect(c, vp, { snap: false }));
      }
      writePipCards(cards);
      syncPipGeometryOnly();
    }, 120));
    window.addEventListener('pagehide', flushAllPipDrafts);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushAllPipDrafts();
    });
  }
  renderPipLayer();
}

export function getPipCards() {
  return cards;
}

export function getPinnedPagesForPaper(paperId) {
  const pages = new Set();
  for (const c of cards) {
    if (c.paperId === paperId && Number.isInteger(c.page) && c.page >= 1) pages.add(c.page);
  }
  return pages;
}

export function getPinnedRegionsForPage(paperId, pageNum) {
  return cards.filter(c => c.paperId === paperId && c.page === pageNum && c.kind === 'crop' && c.rect);
}

export function pinRegionCrop({ paper, page, rect, imageDataUrl, caption = '' }) {
  if (!paper) return null;
  flushAllPipDrafts();
  const pageTag = `P.${String(page || 1).padStart(2, '0')}`;
  const title = caption
    ? `画中画钉图 · ${caption} (来自 ${pageTag})`
    : `画中画钉图 · ${shortPaperChipLabel(paper, 16)} (${pageTag})`;
  const res = upsertPipCard(cards, {
    kind: 'crop',
    paperId: paper.id,
    paperTitle: paper.title,
    title,
    page: page || 1,
    rect,
    caption,
    autoCaption: caption,
    imageDataUrl: imageDataUrl || '',
  }, viewport(), computeVisibleDrawerInsets());
  cards = res.cards;
  zOrders.set(res.active.id, ++zCounter);
  renderPipLayer();
  hooks.onNotesMutated?.();
  if (res.evicted) toast(`已钉住区域（自动替换最早的悬浮卡「${res.evicted.title.slice(0, 16)}」）`, { type: 'ok' });
  else toast(`已钉为画中画悬浮窗 · ${pageTag}`, { type: 'ok' });
  return res.active;
}

export function pinWholePage({ paper, page, imageDataUrl = '', sectionLabel = '', rect = null }) {
  if (!paper) return null;
  flushAllPipDrafts();
  const pageTag = `P.${String(page || 1).padStart(2, '0')}`;
  const title = `整页对照 · ${sectionLabel ? sectionLabel + ' · ' : ''}${pageTag}`;
  const res = upsertPipCard(cards, {
    kind: 'page',
    paperId: paper.id,
    paperTitle: paper.title,
    title,
    page: page || 1,
    rect: rect || { x: 0, y: 0, w: 1, h: 1 },
    caption: sectionLabel,
    autoCaption: sectionLabel,
    imageDataUrl,
  }, viewport(), computeVisibleDrawerInsets());
  cards = res.cards;
  zOrders.set(res.active.id, ++zCounter);
  renderPipLayer();
  hooks.onNotesMutated?.();
  toast(`已将 ${pageTag} 钉为画中画悬浮卡`, { type: 'ok' });
  return res.active;
}

export function pinNoteCard({ paper, note }) {
  if (!paper || !note) return null;
  flushAllPipDrafts();
  const page = note.anchor?.page || paper.readerPos?.page || 1;
  const pageTag = `P.${String(page).padStart(2, '0')}`;
  const kindTitle = note.type === 'question' ? '待解疑问便签' : '悬浮随笔便签';
  const res = upsertPipCard(cards, {
    kind: 'note',
    paperId: paper.id,
    paperTitle: paper.title,
    title: `${kindTitle} · ${shortPaperChipLabel(paper, 16)}`,
    page,
    rect: note.anchor?.rects?.[0] || null,
    noteId: note.id,
    quote: note.quote || '',
  }, viewport(), computeVisibleDrawerInsets());
  cards = res.cards;
  zOrders.set(res.active.id, ++zCounter);
  renderPipLayer();
  hooks.onNotesMutated?.();
  toast(`已弹出悬浮便签 · 锚定 ${pageTag}`, { type: 'ok' });
  return res.active;
}

export function pinReviewCard({ paper }) {
  if (!paper) return null;
  flushAllPipDrafts();
  const page = paper.readerPos?.page || 1;
  const res = upsertPipCard(cards, {
    kind: 'review',
    paperId: paper.id,
    paperTitle: paper.title,
    title: `精读复盘悬浮卡 · ${shortPaperChipLabel(paper, 18)}`,
    page,
  }, viewport(), computeVisibleDrawerInsets());
  cards = res.cards;
  zOrders.set(res.active.id, ++zCounter);
  renderPipLayer();
  toast('已弹出悬浮复盘卡（边滚正文边记，自动防丢稿保存）', { type: 'ok' });
  return res.active;
}

export function closePipCard(cardId) {
  flushCardController(cardId, true);
  zOrders.delete(cardId);
  cards = cards.filter(c => c.id !== cardId);
  writePipCards(cards);
  renderPipLayer();
  hooks.onNotesMutated?.();
}

export function resetPipLayer() {
  disposeAllCardControllers(true);
  cards = [];
  writePipCards([]);
  renderPipLayer();
  hooks.onNotesMutated?.();
}

function syncPipGeometryOnly() {
  const host = $('#pipLayer');
  if (!host) return;
  for (const c of cards) {
    const el = host.querySelector(`.pip-card[data-pip-id="${CSS.escape(c.id)}"]`);
    if (!el) continue;
    el.style.left = c.x + 'px';
    el.style.top = c.y + 'px';
    el.style.width = c.w + 'px';
    if (c.collapsed) {
      el.style.height = '40px';
      el.classList.add('is-collapsed');
    } else {
      el.style.height = c.h + 'px';
      el.classList.remove('is-collapsed');
    }
  }
}

async function hydrateMissingCropImages(host) {
  const mySeq = pipHydrateSeq;
  for (const snapshot of [...cards]) {
    if (!['crop', 'page'].includes(snapshot.kind) || snapshot.imageDataUrl) continue;
    const cardId = snapshot.id;
    const paperId = snapshot.paperId;
    const pageNum = snapshot.page;
    const rect = snapshot.rect;
    const kind = snapshot.kind;
    const pdf = hooks.getPdfForPaper?.(paperId);
    if (!pdf || pdf.destroyed || !pageNum) continue;
    try {
      const url = kind === 'page'
        ? await pdf.renderPageImage(pageNum, { maxWidth: 960, quality: 0.8 })
        : await pdf.renderRegion(pageNum, rect || { x: 0.05, y: 0.05, w: 0.9, h: 0.45 }, { targetWidth: 1100 });
      if (!url || mySeq !== pipHydrateSeq || pdf.destroyed) continue;
      if (!(store.state.papers || []).some(p => p.id === paperId)) continue;
      const live = getCardById(cardId);
      if (!live || live.paperId !== paperId) continue;
      live.imageDataUrl = url;
      writePipCards(cards);
      const img = host.querySelector(`.pip-card[data-pip-id="${CSS.escape(cardId)}"] img.pip-crop-img`);
      if (img) img.src = url;
    } catch {}
  }
}

export function renderPipLayer() {
  const host = $('#pipLayer');
  if (!host) return;
  disposeAllCardControllers(true);

  // Drop cards whose paper was deleted (including when the last paper is deleted -> validPaperIds.size === 0),
  // preserving recovery state ONLY if store initialization failed/corrupted (fixes P1-10).
  const storeHealthy = !store._initializing && !store.lastSaveError && !store._staticError && !store.loadInfo?.corrupt;
  const validPaperIds = new Set((store.state.papers || []).map(p => p.id));
  if (storeHealthy) {
    const filtered = cards.filter(c => validPaperIds.has(c.paperId));
    if (filtered.length !== cards.length) {
      cards = filtered;
      writePipCards(cards);
    } else if (cards.length === 0 && hasPersistedPipArtifacts()) {
      // Sweep any orphaned pr-v4-ui:pips / pr-v4-ui:crop:* keys left in storage
      writePipCards([]);
    }
  }

  if (!cards.length) {
    host.innerHTML = '';
    host.hidden = true;
    document.body.classList.remove('has-active-pips');
    return;
  }
  host.hidden = false;
  document.body.classList.add('has-active-pips');

  render(host, cards.map(c => renderSinglePipCard(c)));
  for (const c of cards) {
    const el = host.querySelector(`.pip-card[data-pip-id="${CSS.escape(c.id)}"]`);
    if (el) wirePipCardInteractions(el, c.id);
  }
  hydrateMissingCropImages(host);
}

function renderSinglePipCard(c) {
  const z = zOrders.get(c.id) || 10;
  const pageTag = c.page ? `P.${String(c.page).padStart(2, '0')}` : '';
  const dotClass = c.kind === 'review' ? 'dot-review' : c.kind === 'note' ? 'dot-note' : 'dot-crop';
  const note = c.kind === 'note' && c.noteId
    ? store.state.notes.find(n => n.id === c.noteId)
    : null;
  const noteText = (c.kind === 'note' && c.noteId && pendingNoteBuffers.has(c.noteId))
    ? pendingNoteBuffers.get(c.noteId).text
    : (note ? note.text : '');
  const rev = c.kind === 'review' ? reviewFor(c.paperId) : null;

  return html`<section
    class="pip-card pip-kind-${c.kind} ${c.collapsed ? 'is-collapsed' : ''}"
    data-pip-id="${c.id}"
    data-pip-paper="${c.paperId}"
    data-pip-page="${c.page || ''}"
    style="left:${c.x}px;top:${c.y}px;width:${c.w}px;height:${c.collapsed ? 40 : c.h}px;z-index:${z}"
    aria-label="${c.title}">
    <div class="pip-grab-pill" aria-hidden="true"></div>
    <header class="pip-head" data-pip-drag>
      <span class="pip-dot ${dotClass}" aria-hidden="true"></span>
      <strong class="pip-title truncate" title="${c.title}">${c.title}</strong>
      <div class="pip-head-actions">
        ${pageTag ? html`<button type="button" class="pip-jump-btn" data-pip-jump title="跳回原文锚点 ${pageTag}">锚定 ${pageTag} ↗</button>` : ''}
        <button type="button" class="pip-icon-btn" data-pip-collapse title="${c.collapsed ? '展开悬浮卡' : '折叠为迷你胶囊'}" aria-label="${c.collapsed ? '展开' : '折叠'}">${c.collapsed ? '+' : '−'}</button>
        <button type="button" class="pip-icon-btn pip-close-btn" data-pip-close title="关闭悬浮卡" aria-label="关闭">×</button>
      </div>
    </header>
    <div class="pip-body" ${c.collapsed ? 'hidden' : ''}>
      ${['crop', 'page'].includes(c.kind) ? html`
        <div class="pip-image-stage">
          ${c.imageDataUrl
            ? html`<img class="pip-crop-img" src="${c.imageDataUrl}" alt="${c.title}" draggable="false">`
            : html`<div class="pip-img-loading">正在渲染高清裁切图…</div>`}
        </div>
        <div class="pip-foot-bar">
          <input type="text" class="pip-caption-input" data-pip-caption placeholder="补充图注或对比备忘（如 Fig. 4 峰值张力）…" value="${c.caption || ''}">
          <button type="button" class="pip-foot-link" data-pip-split title="在右侧并排分屏打开原页">⇄ 并排</button>
        </div>
      ` : c.kind === 'note' ? html`
        ${(note?.quote || c.quote) ? html`<blockquote class="pip-quote">${(note?.quote || c.quote).slice(0, 220)}</blockquote>` : ''}
        <textarea class="pip-note-editor" data-pip-note-text aria-label="悬浮随笔内容" placeholder="边滚读全文边记下跨页推导或对比想法（自动保存）…">${noteText}</textarea>
        <div class="pip-foot-bar">
          <span class="pip-autosave-hint" data-pip-status>${note?.type === 'question' ? (note.resolved ? '已解疑问' : '? 待解疑问 · 自动保存') : '随笔实时同步至本地库'}</span>
          <button type="button" class="pip-foot-link" data-pip-split title="切换双纸无框并排核对 (⌘⇧S)">⇄ 双纸并排核对</button>
        </div>
      ` : html`
        <div class="pip-review-fields">
          <label class="pip-mini-field">
            <span>核心问题与方法</span>
            <textarea rows="2" data-pip-rev="summary" placeholder="核心问题、方法机制与关键证据…">${rev?.human?.summary || ''}</textarea>
          </label>
          <label class="pip-mini-field">
            <span>研究收获与启发</span>
            <textarea rows="2" data-pip-rev="takeaways" placeholder="与我课题的关联、可复用模块…">${rev?.human?.takeaways || ''}</textarea>
          </label>
          <label class="pip-mini-field">
            <span>局限与待解空白</span>
            <textarea rows="2" data-pip-rev="gaps" placeholder="尚未证明的假设或边界条件…">${rev?.human?.gaps || ''}</textarea>
          </label>
        </div>
        <div class="pip-foot-bar">
          <span class="pip-autosave-hint" data-pip-rev-status>${rev?.draftAt ? '已保存 · ' + fmtDateTime(rev.draftAt) : '输入即自动防丢稿保存'}</span>
          <button type="button" class="pip-foot-link" data-pip-split>⇄ 双纸并排</button>
        </div>
      `}
    </div>
    <div class="pip-resize-handle" data-pip-resize title="拖拽无级缩放尺寸" aria-label="缩放悬浮卡" ${c.collapsed ? 'hidden' : ''}></div>
  </section>`;
}

function wirePipCardInteractions(el, cardId) {
  const initial = getCardById(cardId);
  if (!initial) return;
  const paperId = initial.paperId;

  const bringToFront = () => {
    const z = ++zCounter;
    zOrders.set(cardId, z);
    el.style.zIndex = String(z);
  };

  el.addEventListener('pointerdown', bringToFront);

  // Header pointer drag with live card lookup, viewport clamping & magnetic edge snap
  const head = $('[data-pip-drag]', el);
  if (head) {
    head.addEventListener('dblclick', e => {
      if (e.target.closest('button')) return;
      toggleCollapse();
    });
    head.addEventListener('pointerdown', e => {
      if (e.button !== 0 || e.target.closest('button, input, textarea')) return;
      const startCard = getCardById(cardId);
      if (!startCard) return;
      e.preventDefault();
      bringToFront();
      head.setPointerCapture(e.pointerId);
      el.classList.add('is-dragging');
      const startX = e.clientX;
      const startY = e.clientY;
      const origX = startCard.x;
      const origY = startCard.y;

      const onMove = ev => {
        const cur = getCardById(cardId);
        if (!cur) return;
        const next = clampAndSnapPipRect({
          x: origX + (ev.clientX - startX),
          y: origY + (ev.clientY - startY),
          w: cur.w,
          h: cur.h,
          collapsed: cur.collapsed,
        }, viewport(), { snap: true });
        cur.x = next.x;
        cur.y = next.y;
        el.style.left = next.x + 'px';
        el.style.top = next.y + 'px';
        el.classList.toggle('is-snapped', Boolean(next.snappedX || next.snappedY));
      };

      const onUp = () => {
        head.removeEventListener('pointermove', onMove);
        head.removeEventListener('pointerup', onUp);
        head.removeEventListener('pointercancel', onUp);
        el.classList.remove('is-dragging');
        setTimeout(() => el.classList.remove('is-snapped'), 240);
        writePipCards(cards);
      };

      head.addEventListener('pointermove', onMove);
      head.addEventListener('pointerup', onUp);
      head.addEventListener('pointercancel', onUp);
    });
  }

  // Bottom-right continuous resize handle with live card lookup
  const resizer = $('[data-pip-resize]', el);
  if (resizer) {
    resizer.addEventListener('pointerdown', e => {
      const startCard = getCardById(cardId);
      if (e.button !== 0 || !startCard || startCard.collapsed) return;
      e.preventDefault();
      e.stopPropagation();
      bringToFront();
      resizer.setPointerCapture(e.pointerId);
      el.classList.add('is-resizing');
      const startX = e.clientX;
      const startY = e.clientY;
      const origW = startCard.w;
      const origH = startCard.h;

      const onMove = ev => {
        const cur = getCardById(cardId);
        if (!cur) return;
        const next = clampAndSnapPipRect({
          x: cur.x,
          y: cur.y,
          w: origW + (ev.clientX - startX),
          h: origH + (ev.clientY - startY),
          collapsed: false,
        }, viewport(), { snap: false });
        cur.w = next.w;
        cur.h = next.h;
        cur.x = next.x;
        cur.y = next.y;
        el.style.width = next.w + 'px';
        el.style.height = next.h + 'px';
        el.style.left = next.x + 'px';
        el.style.top = next.y + 'px';
      };

      const onUp = () => {
        resizer.removeEventListener('pointermove', onMove);
        resizer.removeEventListener('pointerup', onUp);
        resizer.removeEventListener('pointercancel', onUp);
        el.classList.remove('is-resizing');
        writePipCards(cards);
      };

      resizer.addEventListener('pointermove', onMove);
      resizer.addEventListener('pointerup', onUp);
      resizer.addEventListener('pointercancel', onUp);
    });
  }

  function toggleCollapse() {
    flushCardController(cardId, false);
    const cur = getCardById(cardId);
    if (!cur) return;
    cur.collapsed = !cur.collapsed;
    const clamped = clampAndSnapPipRect(cur, viewport(), { snap: false });
    cur.x = clamped.x;
    cur.y = clamped.y;
    writePipCards(cards);
    renderPipLayer();
  }

  $('[data-pip-collapse]', el)?.addEventListener('click', toggleCollapse);
  $('[data-pip-close]', el)?.addEventListener('click', () => closePipCard(cardId));
  $('[data-pip-jump]', el)?.addEventListener('click', () => {
    const cur = getCardById(cardId);
    if (cur) hooks.onJumpToAnchor?.(cur);
  });
  $('[data-pip-split]', el)?.addEventListener('click', () => {
    const cur = getCardById(cardId);
    if (cur) hooks.onOpenSplit?.(cur.paperId, cur.page || 1);
  });

  const flushFns = [];
  const cancelFns = [];
  const disposeFns = [];

  // Caption edit for crop/page cards: synchronous live state update + debounced storage write (fixes P1-2)
  const capInput = $('[data-pip-caption]', el);
  if (capInput) {
    const persistCap = debounce(() => {
      if (!getCardById(cardId)) return;
      writePipCards(cards);
    }, 250);
    capInput.addEventListener('input', () => {
      const cur = getCardById(cardId);
      if (!cur) return;
      cur.caption = capInput.value.trim();
      cur.userEditedCaption = cur.caption.length > 0;
      const pageTag = cur.page ? `P.${String(cur.page).padStart(2, '0')}` : '';
      if (cur.caption && cur.kind === 'crop') {
        cur.title = `画中画钉图 · ${cur.caption} (来自 ${pageTag})`;
        const titleEl = $('.pip-title', el);
        if (titleEl) titleEl.textContent = cur.title;
      }
      persistCap();
    });
    flushFns.push(() => persistCap.flush());
    cancelFns.push(() => persistCap.cancel());
  }

  // Note text live sync to store.state.notes with synchronous draft + dirty buffer + 0ms quota commit (fixes P1-1)
  const noteInput = $('[data-pip-note-text]', el);
  if (noteInput && initial.noteId) {
    const noteId = initial.noteId;
    const statusEl = $('[data-pip-status]', el);

    const commitNoteNow = () => {
      const curCard = getCardById(cardId);
      if (!curCard) return null;
      const target = store.state.notes.find(n => n.id === noteId && n.paperId === curCard.paperId);
      if (!target) {
        pendingNoteBuffers.delete(noteId);
        removePipNoteDraftRecord(noteId);
        return null;
      }
      const val = noteInput.isConnected ? noteInput.value : (pendingNoteBuffers.get(noteId)?.text ?? target.text);
      const buf = pendingNoteBuffers.get(noteId);
      const snapSeq = buf ? buf.seq : 0;

      if (target.text === val) {
        if (buf) {
          return Promise.resolve(store._idbWritePromise).then(() => {
            const latest = pendingNoteBuffers.get(noteId);
            if (latest && latest.seq <= snapSeq) {
              pendingNoteBuffers.delete(noteId);
              removePipNoteDraftRecord(noteId);
            }
          });
        }
        return null;
      }

      target.text = val;
      if (target.type === 'highlight' && val.trim()) target.type = 'comment';
      if (buf) {
        if (!buf.inFlight.includes(val)) buf.inFlight = [...buf.inFlight, val].slice(-4);
        writePipNoteDraftRecord(noteId, {
          v: 1, paperId: curCard.paperId, noteId, text: val, base: buf.base, inFlight: buf.inFlight,
          updatedAt: new Date().toISOString(),
        });
      }
      const res = store.save();
      hooks.onNotesMutated?.();
      if (res?.ok && res.durable) {
        return res.durable.then(() => {
          const latest = pendingNoteBuffers.get(noteId);
          if (latest && latest.seq <= snapSeq) {
            pendingNoteBuffers.delete(noteId);
            removePipNoteDraftRecord(noteId);
          } else if (latest) {
            latest.base = val;
            latest.inFlight = latest.inFlight.filter(v => v !== val);
            writePipNoteDraftRecord(noteId, {
              v: 1, paperId: curCard.paperId, noteId, text: latest.text, base: latest.base,
              inFlight: latest.inFlight, updatedAt: new Date().toISOString(),
            });
          }
          if (statusEl?.isConnected && (!latest || latest.seq <= snapSeq)) {
            statusEl.textContent = '已自动保存 ✓';
          }
        }).catch(() => {});
      }
      return null;
    };

    const debouncedNoteSave = debounce(() => { commitNoteNow(); }, 400);
    const immediateCommitter = createImmediateSingleFlightCommitter(commitNoteNow);

    noteInput.addEventListener('input', () => {
      const curCard = getCardById(cardId);
      if (!curCard) return;
      const target = store.state.notes.find(n => n.id === noteId && n.paperId === curCard.paperId);
      if (!target) return;
      const val = noteInput.value;
      let buf = pendingNoteBuffers.get(noteId);
      if (!buf) {
        buf = {
          cardId,
          paperId: curCard.paperId,
          noteId,
          text: val,
          base: target.text || '',
          inFlight: [],
          seq: 0,
        };
        pendingNoteBuffers.set(noteId, buf);
      } else {
        buf.cardId = cardId;
        buf.text = val;
      }
      buf.seq++;
      const lsSaved = writePipNoteDraftRecord(noteId, {
        v: 1,
        paperId: curCard.paperId,
        noteId,
        text: val,
        base: buf.base,
        inFlight: buf.inFlight,
        updatedAt: new Date().toISOString(),
      });
      if (!lsSaved) {
        if (statusEl) statusEl.textContent = QUOTA_WARNING;
        debouncedNoteSave.cancel();
        immediateCommitter.triggerImmediate();
      } else {
        if (statusEl) statusEl.textContent = '保存中…';
        debouncedNoteSave();
      }
    });

    flushFns.push(() => {
      debouncedNoteSave.cancel();
      immediateCommitter.flushSync();
    });
    cancelFns.push(() => {
      debouncedNoteSave.cancel();
      immediateCommitter.dispose();
    });
    disposeFns.push(() => immediateCommitter.dispose());
  }

  // Structured review 3-field autosave wired through review-draft.js + 0ms single-flight quota commit (fixes P1-11)
  const revInputs = $$('[data-pip-rev]', el);
  if (revInputs.length) {
    const inputs = Object.fromEntries(revInputs.map(node => [node.dataset.pipRev, node]));
    const shown = Object.fromEntries(Object.entries(inputs).map(([k, node]) => [k, node.value]));
    const committed = { ...shown };
    const dirty = new Set();
    const statusEl = $('[data-pip-rev-status]', el);
    let seq = 0;
    let latestUnprotectedToken = 0;

    const commitRevNow = () => {
      const curCard = getCardById(cardId);
      if (!curCard) return null;
      const before = {};
      const savedFields = {};
      const cur = reviewFor(curCard.paperId);
      for (const key of dirty) {
        if (!inputs[key]?.isConnected) continue;
        const text = inputs[key].value;
        if (text === shown[key]) continue;
        before[key] = shown[key];
        cur.human[key] = shown[key] = savedFields[key] = text;
      }
      dirty.clear();
      if (!Object.keys(before).length) {
        if (latestUnprotectedToken > 0) {
          const snap = latestUnprotectedToken;
          return Promise.resolve(store._idbWritePromise).then(() => clearUnprotectedReviewDraft(curCard.paperId, snap));
        }
        return null;
      }
      const at = cur.draftAt = new Date().toISOString();
      const revSeq = ++seq;
      const tokenSnap = latestUnprotectedToken;
      markReviewDraftInFlight(curCard.paperId, savedFields);
      const res = store.save({ paperId: curCard.paperId, before });
      if (res.ok && res.durable) {
        return res.durable.then(() => {
          Object.assign(committed, savedFields);
          acknowledgeReviewDraft(curCard.paperId, savedFields, tokenSnap);
          if (revSeq === seq && statusEl?.isConnected) statusEl.textContent = '已存本机 · ' + fmtDateTime(at);
        }).catch(() => {});
      }
      return null;
    };

    const saveRev = debounce(() => { commitRevNow(); }, 600);
    const immediateRev = createImmediateSingleFlightCommitter(commitRevNow);
    const flushRev = () => {
      saveRev.cancel();
      immediateRev.flushSync();
    };
    const unregisterGlobal = registerReviewEditorFlusher(flushRev);

    flushFns.push(flushRev);
    cancelFns.push(() => {
      saveRev.cancel();
      immediateRev.dispose();
    });
    disposeFns.push(() => {
      unregisterGlobal();
      immediateRev.dispose();
    });

    for (const [key, node] of Object.entries(inputs)) {
      node.addEventListener('input', () => {
        const curCard = getCardById(cardId);
        if (!curCard) return;
        seq++;
        dirty.add(key);
        const validIds = new Set(store.state.papers.map(x => x.id));
        const draftRes = stageReviewDraftField(curCard.paperId, key, node.value, committed[key], { validPaperIds: validIds });
        if (!draftRes.saved) {
          latestUnprotectedToken = Math.max(latestUnprotectedToken, draftRes.unprotectedToken || 0);
          if (statusEl) statusEl.textContent = QUOTA_WARNING;
          saveRev.cancel();
          immediateRev.triggerImmediate();
        } else {
          if (statusEl) statusEl.textContent = '正在自动保存…';
          saveRev();
        }
      });
    }
  }

  activeCardControllers.set(cardId, {
    paperId,
    flush: () => flushFns.forEach(fn => fn()),
    cancel: () => cancelFns.forEach(fn => fn()),
    dispose: () => disposeFns.forEach(fn => fn()),
  });
}
