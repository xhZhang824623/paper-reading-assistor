// ④ 画中画（PiP）自由拖拽缩放磁吸悬浮钉卡层（Region Crop-to-PiP / Whole-Page Pin / Note Sticky / Review Sticky）
// Pointer Events 60fps 自由拖拽 + 视口边界磁吸防拖丢 + 右下角无级缩放 + 迷你胶囊折叠 + 一键跳回原页锚点 + 复盘防丢稿自动保存。

import { store, reviewFor } from '../state/store.js';
import { $, $$, html, render, toast, debounce, fmtDateTime } from './dom.js';
import { icon } from './icons.js';
import {
  readPipCards,
  writePipCards,
  upsertPipCard,
  clampAndSnapPipRect,
  shortPaperChipLabel,
} from './v4-state.js';
import {
  QUOTA_WARNING,
  stageReviewDraftField,
  markReviewDraftInFlight,
  acknowledgeReviewDraft,
  clearUnprotectedReviewDraft,
} from './review-draft.js';

let cards = [];
let hooks = {
  onJumpToAnchor: null,
  onOpenSplit: null,
  onNotesMutated: null,
  getPdfForPaper: null,
};
let initialized = false;
let zCounter = 10;
const zOrders = new Map();
const activeReviewFlushers = new Map();

function viewport() {
  return { width: window.innerWidth || 1440, height: window.innerHeight || 900 };
}

function flushAllPipReviews() {
  for (const fn of activeReviewFlushers.values()) {
    try { fn(); } catch {}
  }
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
      cards = cards.map(c => ({ ...c, ...clampAndSnapPipRect(c, vp, { snap: false }) }));
      writePipCards(cards);
      syncPipGeometryOnly();
    }, 120));
    window.addEventListener('pagehide', flushAllPipReviews);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushAllPipReviews();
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
    imageDataUrl: imageDataUrl || '',
  }, viewport());
  cards = res.cards;
  zOrders.set(res.active.id, ++zCounter);
  renderPipLayer();
  hooks.onNotesMutated?.();
  if (res.evicted) toast(`已钉住区域（自动替换最早的悬浮卡「${res.evicted.title.slice(0, 16)}」）`, { type: 'ok' });
  else toast(`已钉为画中画悬浮窗 · ${pageTag}`, { type: 'ok' });
  return res.active;
}

export function pinWholePage({ paper, page, imageDataUrl = '', sectionLabel = '' }) {
  if (!paper) return null;
  const pageTag = `P.${String(page || 1).padStart(2, '0')}`;
  const title = `整页对照 · ${sectionLabel ? sectionLabel + ' · ' : ''}${pageTag}`;
  const res = upsertPipCard(cards, {
    kind: 'page',
    paperId: paper.id,
    paperTitle: paper.title,
    title,
    page: page || 1,
    rect: { x: 0, y: 0, w: 1, h: 1 },
    caption: sectionLabel,
    imageDataUrl,
  }, viewport());
  cards = res.cards;
  zOrders.set(res.active.id, ++zCounter);
  renderPipLayer();
  hooks.onNotesMutated?.();
  toast(`已将 ${pageTag} 钉为画中画悬浮卡`, { type: 'ok' });
  return res.active;
}

export function pinNoteCard({ paper, note }) {
  if (!paper || !note) return null;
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
  }, viewport());
  cards = res.cards;
  zOrders.set(res.active.id, ++zCounter);
  renderPipLayer();
  hooks.onNotesMutated?.();
  toast(`已弹出悬浮便签 · 锚定 ${pageTag}`, { type: 'ok' });
  return res.active;
}

export function pinReviewCard({ paper }) {
  if (!paper) return null;
  const page = paper.readerPos?.page || 1;
  const res = upsertPipCard(cards, {
    kind: 'review',
    paperId: paper.id,
    paperTitle: paper.title,
    title: `精读复盘悬浮卡 · ${shortPaperChipLabel(paper, 18)}`,
    page,
  }, viewport());
  cards = res.cards;
  zOrders.set(res.active.id, ++zCounter);
  renderPipLayer();
  toast('已弹出悬浮复盘卡（边滚正文边记，自动防丢稿保存）', { type: 'ok' });
  return res.active;
}

export function closePipCard(cardId) {
  const flusher = activeReviewFlushers.get(cardId);
  if (flusher) {
    try { flusher(); } catch {}
    activeReviewFlushers.delete(cardId);
  }
  cards = cards.filter(c => c.id !== cardId);
  writePipCards(cards);
  renderPipLayer();
  hooks.onNotesMutated?.();
}

export function resetPipLayer() {
  flushAllPipReviews();
  activeReviewFlushers.clear();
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
  for (const c of cards) {
    if (!['crop', 'page'].includes(c.kind) || c.imageDataUrl) continue;
    const pdf = hooks.getPdfForPaper?.(c.paperId);
    if (!pdf || !c.page) continue;
    try {
      const url = c.kind === 'page'
        ? await pdf.renderPageImage(c.page, { maxWidth: 960, quality: 0.8 })
        : await pdf.renderRegion(c.page, c.rect || { x: 0.05, y: 0.05, w: 0.9, h: 0.45 }, { targetWidth: 1100 });
      if (!url) continue;
      c.imageDataUrl = url;
      writePipCards(cards);
      const img = host.querySelector(`.pip-card[data-pip-id="${CSS.escape(c.id)}"] img.pip-crop-img`);
      if (img) img.src = url;
    } catch {}
  }
}

export function renderPipLayer() {
  const host = $('#pipLayer');
  if (!host) return;
  flushAllPipReviews();
  activeReviewFlushers.clear();

  // Drop cards whose paper was deleted
  const validPaperIds = new Set((store.state.papers || []).map(p => p.id));
  if (validPaperIds.size > 0) {
    const filtered = cards.filter(c => validPaperIds.has(c.paperId));
    if (filtered.length !== cards.length) {
      cards = filtered;
      writePipCards(cards);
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
    if (el) wirePipCardInteractions(el, c);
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
        <textarea class="pip-note-editor" data-pip-note-text aria-label="悬浮随笔内容" placeholder="边滚读全文边记下跨页推导或对比想法（自动保存）…">${note ? note.text : ''}</textarea>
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

function wirePipCardInteractions(el, card) {
  const bringToFront = () => {
    const z = ++zCounter;
    zOrders.set(card.id, z);
    el.style.zIndex = String(z);
  };

  el.addEventListener('pointerdown', bringToFront);

  // Header pointer drag with viewport clamping & magnetic edge snap
  const head = $('[data-pip-drag]', el);
  if (head) {
    head.addEventListener('dblclick', e => {
      if (e.target.closest('button')) return;
      toggleCollapse();
    });
    head.addEventListener('pointerdown', e => {
      if (e.button !== 0 || e.target.closest('button, input, textarea')) return;
      e.preventDefault();
      bringToFront();
      head.setPointerCapture(e.pointerId);
      el.classList.add('is-dragging');
      const startX = e.clientX;
      const startY = e.clientY;
      const origX = card.x;
      const origY = card.y;

      const onMove = ev => {
        const next = clampAndSnapPipRect({
          x: origX + (ev.clientX - startX),
          y: origY + (ev.clientY - startY),
          w: card.w,
          h: card.h,
          collapsed: card.collapsed,
        }, viewport(), { snap: true });
        card.x = next.x;
        card.y = next.y;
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

  // Bottom-right continuous resize handle
  const resizer = $('[data-pip-resize]', el);
  if (resizer) {
    resizer.addEventListener('pointerdown', e => {
      if (e.button !== 0 || card.collapsed) return;
      e.preventDefault();
      e.stopPropagation();
      bringToFront();
      resizer.setPointerCapture(e.pointerId);
      el.classList.add('is-resizing');
      const startX = e.clientX;
      const startY = e.clientY;
      const origW = card.w;
      const origH = card.h;

      const onMove = ev => {
        const next = clampAndSnapPipRect({
          x: card.x,
          y: card.y,
          w: origW + (ev.clientX - startX),
          h: origH + (ev.clientY - startY),
          collapsed: false,
        }, viewport(), { snap: false });
        card.w = next.w;
        card.h = next.h;
        card.x = next.x;
        card.y = next.y;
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
    card.collapsed = !card.collapsed;
    const clamped = clampAndSnapPipRect(card, viewport(), { snap: false });
    card.x = clamped.x;
    card.y = clamped.y;
    writePipCards(cards);
    renderPipLayer();
  }

  $('[data-pip-collapse]', el)?.addEventListener('click', toggleCollapse);
  $('[data-pip-close]', el)?.addEventListener('click', () => closePipCard(card.id));
  $('[data-pip-jump]', el)?.addEventListener('click', () => {
    hooks.onJumpToAnchor?.(card);
  });
  $('[data-pip-split]', el)?.addEventListener('click', () => {
    hooks.onOpenSplit?.(card.paperId, card.page || 1);
  });

  // Caption edit for crop/page cards
  const capInput = $('[data-pip-caption]', el);
  if (capInput) {
    const saveCap = debounce(() => {
      card.caption = capInput.value.trim();
      const pageTag = card.page ? `P.${String(card.page).padStart(2, '0')}` : '';
      if (card.caption && card.kind === 'crop') {
        card.title = `画中画钉图 · ${card.caption} (来自 ${pageTag})`;
        const titleEl = $('.pip-title', el);
        if (titleEl) titleEl.textContent = card.title;
      }
      writePipCards(cards);
    }, 350);
    capInput.addEventListener('input', saveCap);
  }

  // Note text live sync to store.state.notes
  const noteInput = $('[data-pip-note-text]', el);
  if (noteInput && card.noteId) {
    const statusEl = $('[data-pip-status]', el);
    const saveNote = debounce(() => {
      const target = store.state.notes.find(n => n.id === card.noteId);
      if (!target) return;
      const val = noteInput.value.trim();
      if (target.text === val) return;
      target.text = val;
      if (target.type === 'highlight' && val) target.type = 'comment';
      const res = store.save();
      hooks.onNotesMutated?.();
      if (res.ok && statusEl) {
        res.durable.then(() => {
          if (statusEl.isConnected) statusEl.textContent = '已自动保存 ✓';
        }).catch(() => {});
      }
    }, 400);
    noteInput.addEventListener('input', () => {
      if (statusEl) statusEl.textContent = '保存中…';
      saveNote();
    });
  }

  // Structured review 3-field autosave wired through review-draft.js fast-reload protection!
  const revInputs = $$('[data-pip-rev]', el);
  if (revInputs.length) {
    const inputs = Object.fromEntries(revInputs.map(node => [node.dataset.pipRev, node]));
    const shown = Object.fromEntries(Object.entries(inputs).map(([k, node]) => [k, node.value]));
    const committed = { ...shown };
    const dirty = new Set();
    const statusEl = $('[data-pip-rev-status]', el);
    let seq = 0;
    let latestUnprotectedToken = 0;

    const saveRev = debounce(() => {
      const before = {};
      const savedFields = {};
      const cur = reviewFor(card.paperId);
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
          Promise.resolve(store._idbWritePromise).then(() => clearUnprotectedReviewDraft(card.paperId, snap));
        }
        return;
      }
      const at = cur.draftAt = new Date().toISOString();
      const revSeq = ++seq;
      const tokenSnap = latestUnprotectedToken;
      markReviewDraftInFlight(card.paperId, savedFields);
      const res = store.save({ paperId: card.paperId, before });
      if (res.ok) {
        res.durable.then(() => {
          Object.assign(committed, savedFields);
          acknowledgeReviewDraft(card.paperId, savedFields, tokenSnap);
          if (revSeq === seq && statusEl?.isConnected) statusEl.textContent = '已存本机 · ' + fmtDateTime(at);
        }).catch(() => {});
      }
    }, 600);

    activeReviewFlushers.set(card.id, () => saveRev.flush?.());

    for (const [key, node] of Object.entries(inputs)) {
      node.addEventListener('input', () => {
        seq++;
        dirty.add(key);
        const validIds = new Set(store.state.papers.map(x => x.id));
        const draftRes = stageReviewDraftField(card.paperId, key, node.value, committed[key], { validPaperIds: validIds });
        if (!draftRes.saved) {
          latestUnprotectedToken = Math.max(latestUnprotectedToken, draftRes.unprotectedToken || 0);
          if (statusEl) statusEl.textContent = QUOTA_WARNING;
        } else if (statusEl) {
          statusEl.textContent = '正在自动保存…';
        }
        saveRev();
      });
    }
  }
}
