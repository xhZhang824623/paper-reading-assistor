// ⑥ Raycast 级 ⌘K 双栏实时预览全局命令中枢（Dual-Pane Instant Preview Spotlight）
// 左栏：跨论文/批注/疑问/复盘/术语瞬时模糊匹配 + 全局快捷指令；
// 右栏：键盘 ↑/↓ 零延迟实时预览原文高亮句、题录进度与 PDF 页面缩略图；Enter 直达锚点，Tab 钉为画中画悬浮卡，⌘Enter 双屏并排！

import * as pdfjsLib from '../../vendor/pdfjs/pdf.min.mjs';
import { store, paperById } from '../state/store.js';
import { dbGet } from '../state/db.js';
import { $, $$, html, render, toast } from './dom.js';
import { icon } from './icons.js';
import { importByIdentifierModal } from './import.js';
import { PAPER_STATUS } from '../state/schema.js';
import {
  searchCommandIndex,
  highlightTokens,
  writeV4Prefs,
} from './v4-state.js';
import {
  pinNoteCard,
  pinWholePage,
  pinReviewCard,
  getPipCards,
} from './pip-cards.js';

pdfjsLib.GlobalWorkerOptions.workerSrc ||= new URL('../../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const pageThumbCache = new Map(); // key `${paperId}:${page}` -> dataUrl

export function purgeCommandCacheForPaper(paperId) {
  if (!paperId) return;
  const prefix = `${paperId}:`;
  for (const key of [...pageThumbCache.keys()]) {
    if (key.startsWith(prefix)) pageThumbCache.delete(key);
  }
}
let isOpen = false;
let query = '';
let results = [];
let activeIdx = 0;
let lastFocusedEl = null;
let previewSeq = 0;
let externalHandlers = {
  onTriggerPipCrop: null,
  onTriggerSplit: null,
};

export function initCommandPalette(handlers = {}) {
  externalHandlers = { ...externalHandlers, ...handlers };
  document.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (isOpen) closeCommandPalette();
      else openCommandPalette();
      return;
    }
    if (!isOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeCommandPalette();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveSelection(1);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveSelection(-1);
      return;
    }
    if (e.key === 'Tab' && results[activeIdx]) {
      e.preventDefault();
      pinSelectedItem(results[activeIdx]);
      return;
    }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && results[activeIdx]) {
      e.preventDefault();
      openSelectedInSplit(results[activeIdx]);
      return;
    }
    if (e.key === 'Enter' && !e.isComposing && results[activeIdx]) {
      e.preventDefault();
      executeItem(results[activeIdx]);
    }
  }, true);
}

export function openCommandPalette(initialQuery = '') {
  const host = $('#cmdPalette');
  if (!host) return;
  if (!isOpen) {
    lastFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  isOpen = true;
  query = String(initialQuery || '');
  activeIdx = 0;
  host.hidden = false;

  const totalPapers = (store.state.papers || []).length;
  render(host, html`<div class="cmd-modal" role="document">
    <header class="cmd-search-bar">
      <span class="cmd-search-icon">${icon('search', 18)}</span>
      <input
        id="cmdInput"
        class="cmd-input"
        type="text"
        value="${query}"
        placeholder="搜索全库论文、公式批注、待解疑问、知识术语或输入动作命令…"
        aria-label="全局命令与检索输入"
        autocomplete="off"
        spellcheck="false">
      <span class="cmd-hit-summary tabular" id="cmdHitSummary">跨 ${totalPapers} 篇全文、公式与随笔瞬时命中</span>
      <button type="button" class="cmd-esc-btn" data-cmd-close title="关闭 (Esc)">ESC</button>
    </header>
    <div class="cmd-split-body">
      <div class="cmd-list-pane" id="cmdList" role="listbox" aria-label="检索命中与快捷命令"></div>
      <aside class="cmd-preview-pane" id="cmdPreview" aria-live="polite"></aside>
    </div>
    <footer class="cmd-foot">
      <span class="cmd-foot-tagline">全程双手不离键盘：瞬时检索、免开页核对原图、一键组装画中画或双纸分屏</span>
      <div class="cmd-foot-keys">
        <span><kbd>↑↓</kbd> 切换预览</span>
        <span><kbd>↵</kbd> 直达锚点</span>
        <span><kbd>Tab</kbd> 钉为悬浮卡</span>
        <span><kbd>⌘↵</kbd> 双屏并排</span>
      </div>
    </footer>
  </div>`);

  host.onclick = e => {
    if (e.target === host || e.target.closest('[data-cmd-close]')) {
      closeCommandPalette();
      return;
    }
    const row = e.target.closest('[data-cmd-idx]');
    if (row) {
      const idx = Number(row.dataset.cmdIdx);
      if (Number.isInteger(idx) && results[idx]) {
        activeIdx = idx;
        executeItem(results[idx]);
      }
      return;
    }
    if (e.target.closest('[data-cmd-exec]') && results[activeIdx]) {
      executeItem(results[activeIdx]);
      return;
    }
    if (e.target.closest('[data-cmd-pin]') && results[activeIdx]) {
      pinSelectedItem(results[activeIdx]);
      return;
    }
    if (e.target.closest('[data-cmd-split]') && results[activeIdx]) {
      openSelectedInSplit(results[activeIdx]);
    }
  };

  $('#cmdList', host).addEventListener('mousemove', e => {
    const row = e.target.closest('[data-cmd-idx]');
    if (!row) return;
    const idx = Number(row.dataset.cmdIdx);
    if (Number.isInteger(idx) && idx !== activeIdx && results[idx]) {
      activeIdx = idx;
      syncActiveRowHighlight();
      renderPreviewPane();
    }
  });

  const input = $('#cmdInput', host);
  input.oninput = () => {
    query = input.value;
    activeIdx = 0;
    refreshResults();
  };

  refreshResults();
  input.focus();
  input.select();
}

export function closeCommandPalette() {
  const host = $('#cmdPalette');
  if (!isOpen || !host) return;
  isOpen = false;
  previewSeq++;
  host.hidden = true;
  host.innerHTML = '';
  if (lastFocusedEl?.isConnected) {
    try { lastFocusedEl.focus({ preventScroll: true }); } catch {}
  }
  lastFocusedEl = null;
}

function moveSelection(delta) {
  if (!results.length) return;
  activeIdx = (activeIdx + delta + results.length) % results.length;
  syncActiveRowHighlight(true);
  renderPreviewPane();
}

function refreshResults() {
  const host = $('#cmdPalette');
  if (!host || !isOpen) return;
  const indexed = searchCommandIndex(store.state, query, {
    currentPaperId: store.state.current?.paperId,
  });
  results = indexed.items;
  if (activeIdx >= results.length) activeIdx = 0;

  const summary = $('#cmdHitSummary', host);
  if (summary) {
    summary.textContent = query.trim()
      ? `命中 ${indexed.counts.papers} 篇论文 · ${indexed.counts.hits} 处段落/批注`
      : `跨 ${(store.state.papers || []).length} 篇全文、批注与术语瞬时检索`;
  }

  const listEl = $('#cmdList', host);
  if (!results.length) {
    render(listEl, html`<div class="cmd-empty">未找到与「${query}」匹配的文献、批注或命令</div>`);
    render($('#cmdPreview', host), html`<div class="cmd-preview-empty">试试换一个关键词（支持标题、作者、原文摘录、批注疑问或术语概念）</div>`);
    return;
  }

  // Render grouped headers preserving exact result indices
  const groupLabels = {
    actions: 'ACTIONS · 快捷动作',
    hits: `DEEP HITS · 命中段落与批注 (${indexed.counts.hits})`,
    papers: `PAPERS · 论文库文献 (${indexed.counts.papers})`,
  };
  const blocks = [];
  let lastGroup = '';
  results.forEach((item, idx) => {
    if (item.group !== lastGroup) {
      lastGroup = item.group;
      blocks.push(html`<div class="cmd-group-head">${groupLabels[item.group] || item.group}</div>`);
    }
    const active = idx === activeIdx;
    blocks.push(html`<button
      type="button"
      class="cmd-item ${active ? 'is-active' : ''} ${item.actionId === 'open-split-pair' ? 'is-featured-action' : ''}"
      role="option"
      id="cmdOpt-${idx}"
      aria-selected="${String(active)}"
      data-cmd-idx="${idx}">
      <div class="cmd-item-main">
        <div class="cmd-item-title">${item.actionId === 'open-split-pair' ? '⇄ ' : item.group === 'actions' ? '✦ ' : ''}${item.title}</div>
        ${item.subtitle ? html`<div class="cmd-item-sub truncate">${item.subtitle}</div>` : ''}
      </div>
      ${item.badge ? html`<span class="cmd-item-badge">${item.badge}</span>`
        : item.shortcut ? html`<kbd class="cmd-item-kbd">${item.shortcut}</kbd>`
        : item.page ? html`<span class="cmd-item-page tabular">P.${String(item.page).padStart(2, '0')}</span>` : ''}
    </button>`);
  });
  render(listEl, blocks);
  renderPreviewPane();
}

function syncActiveRowHighlight(scrollIntoView = false) {
  const listEl = $('#cmdList');
  if (!listEl) return;
  $$('.cmd-item', listEl).forEach((btn, i) => {
    const on = i === activeIdx;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-selected', String(on));
    if (on && scrollIntoView) btn.scrollIntoView({ block: 'nearest' });
  });
}

function renderHighlightedText(text) {
  const segs = highlightTokens(text, query, 280);
  if (!segs.length) return html`<span class="muted">暂无摘录内容</span>`;
  return segs.map(s => s.match ? html`<mark class="cmd-mark">${s.text}</mark>` : html`${s.text}`);
}

function renderHighlightedField(text, maxLen = 260) {
  const segs = highlightTokens(text, query, maxLen);
  if (!segs.length) return '';
  return segs.map(s => s.match ? html`<mark class="cmd-mark">${s.text}</mark>` : html`${s.text}`);
}

async function ensureCachedPageThumb(paperId, pageNum) {
  const key = `${paperId}:${pageNum}`;
  if (pageThumbCache.has(key)) return pageThumbCache.get(key);
  const paper = paperById(paperId);
  if (!paper?.hasPdf || paper.demo) return null;
  let task = null;
  try {
    const blob = await dbGet(paperId);
    if (!blob) return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    task = pdfjsLib.getDocument({ data: bytes });
    const doc = await task.promise;
    const pNum = Math.min(Math.max(1, pageNum || 1), doc.numPages);
    const page = await doc.getPage(pNum);
    const vp1 = page.getViewport({ scale: 1 });
    const scale = Math.min(1.4, 560 / Math.max(1, vp1.width));
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(vp.width);
    canvas.height = Math.ceil(vp.height);
    await page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport: vp }).promise;
    const url = canvas.toDataURL('image/jpeg', 0.78);
    canvas.width = 0;
    canvas.height = 0;
    if (pageThumbCache.size >= 18) {
      const oldest = pageThumbCache.keys().next().value;
      pageThumbCache.delete(oldest);
    }
    pageThumbCache.set(key, url);
    return url;
  } catch {
    return null;
  } finally {
    if (task) await task.destroy().catch(() => {});
  }
}

function renderPreviewPane() {
  const pane = $('#cmdPreview');
  if (!pane) return;
  const item = results[activeIdx];
  if (!item) {
    pane.innerHTML = '';
    return;
  }
  const seq = ++previewSeq;

  if (item.group === 'actions' && item.actionId !== 'open-split-pair') {
    const s = store.state;
    const unclearCount = (s.events || []).filter(e => e.feedback === 'unclear').length;
    render(pane, html`<div class="cmd-preview-card">
      <div class="cmd-preview-eyebrow">
        <span>QUICK COMMAND · 全局快捷指令</span>
        ${item.shortcut ? html`<kbd>${item.shortcut}</kbd>` : ''}
      </div>
      <h3 class="cmd-preview-title">${renderHighlightedField(item.title, 200)}</h3>
      <p class="cmd-preview-desc">${renderHighlightedField(item.subtitle, 240)}</p>
      <div class="cmd-preview-stats">
        <div><span>馆藏论文</span><strong>${s.papers.length} 篇</strong></div>
        <div><span>批注与疑问</span><strong>${s.notes.length + unclearCount} 条</strong></div>
        <div><span>术语与概念</span><strong>${s.knowledge.length} 条</strong></div>
      </div>
      <div class="cmd-preview-actions">
        <button type="button" class="btn btn-primary btn-sm" data-cmd-exec>立即执行 ↵</button>
      </div>
    </div>`);
    return;
  }

  const p = item.paper || (item.paperId ? paperById(item.paperId) : null);
  const page = item.page || p?.readerPos?.page || 1;
  const pageLabel = `P.${String(page).padStart(2, '0')}`;
  const venueText = p?.venue || p?.category || '';
  const yearText = p?.year && !String(venueText).includes(String(p.year)) ? p.year : '';
  const rev = p ? store.state.reviews?.[p.id]?.human : null;
  const anchorRect = item.anchor?.rects?.[0] || null;
  const showCategoryTag = Boolean(p?.category && p.category !== '未分类' && p.category !== venueText);

  render(pane, html`<div class="cmd-preview-card" data-preview-id="${item.id}">
    <div class="cmd-preview-eyebrow">
      <span>INSTANT PREVIEW · 免打开页面即刻核对原文</span>
      <span class="tabular">${renderHighlightedField([venueText, yearText, pageLabel].filter(Boolean).join(' · '), 120)}</span>
    </div>
    <h3 class="cmd-preview-title">${renderHighlightedField(p ? p.title : item.title, 260)}</h3>
    ${p ? html`<div class="cmd-preview-meta">
      <span class="badge">${PAPER_STATUS[p.status] || p.status}</span>
      ${p.authors ? html`<span class="muted truncate">${renderHighlightedField(p.authors, 160)}</span>` : ''}
      ${showCategoryTag ? html`<span class="tag">${renderHighlightedField(p.category, 64)}</span>` : ''}
      ${(p.tags || []).slice(0, 4).map(t => html`<span class="tag">${renderHighlightedField(t, 64)}</span>`)}
    </div>` : ''}

    <div class="cmd-preview-quote-box">
      ${item.quote ? html`<blockquote class="cmd-quote-highlight">“${renderHighlightedText(item.quote)}”</blockquote>` : ''}
      <div class="cmd-snippet-body">${renderHighlightedText(item.snippet || item.subtitle || '')}</div>
    </div>

    ${rev && (rev.summary || rev.takeaways) && item.kind !== 'review' ? html`
      <div class="cmd-preview-review-mini">
        <small>精读复盘摘要</small>
        <p class="clamp-2">${rev.summary || rev.takeaways}</p>
      </div>
    ` : ''}

    ${p?.hasPdf && !p.demo ? html`
      <div class="cmd-thumb-box" id="cmdThumbBox">
        <div class="cmd-thumb-head">
          <span>PAGE PREVIEW · 原页缩略核验 (${pageLabel})</span>
        </div>
        <div class="cmd-thumb-stage" id="cmdThumbStage">
          <span class="small muted">正在提取 ${pageLabel} 预览…</span>
        </div>
      </div>
    ` : ''}

    <div class="cmd-preview-actions">
      <button type="button" class="btn btn-primary btn-sm" data-cmd-exec>
        ${item.actionId === 'open-split-pair' ? '⇄ 立即组装双纸并排 ↵' : `直达原文 ${pageLabel} ↵`}
      </button>
      ${p ? html`<button type="button" class="btn btn-sm" data-cmd-pin title="钉为画中画悬浮卡 (Tab)">⚲ 钉为悬浮卡</button>` : ''}
      ${p ? html`<button type="button" class="btn btn-sm btn-ghost" data-cmd-split title="作为右侧并排分屏打开 (⌘↵)">⇄ 右分屏打开</button>` : ''}
    </div>
  </div>`);

  if (p?.hasPdf && !p.demo) {
    ensureCachedPageThumb(p.id, page).then(url => {
      if (seq !== previewSeq || !isOpen) return;
      const stage = $('#cmdThumbStage', pane);
      if (!stage) return;
      if (!url) {
        stage.innerHTML = '<span class="small muted">原页尚未缓存</span>';
        return;
      }
      render(stage, html`<div class="cmd-thumb-img-wrap">
        <img src="${url}" alt="${p.title} ${pageLabel}">
        ${anchorRect ? html`<i class="cmd-thumb-anchor-box" style="left:${anchorRect.x * 100}%;top:${anchorRect.y * 100}%;width:${Math.max(8, anchorRect.w * 100)}%;height:${Math.max(3.5, anchorRect.h * 100)}%"></i>` : ''}
      </div>`);
    });
  }
}

function pinSelectedItem(item) {
  const p = item.paper || (item.paperId ? paperById(item.paperId) : null);
  if (!p) {
    toast('当前选中项是全局动作，按 Enter 执行');
    return;
  }
  const paperSnap = { id: p.id, title: p.title };
  closeCommandPalette();
  if (item.note) {
    pinNoteCard({ paper: p, note: item.note });
  } else if (item.kind === 'review') {
    pinReviewCard({ paper: p });
  } else if (p.hasPdf && !p.demo) {
    const page = item.page || p.readerPos?.page || 1;
    const cached = pageThumbCache.get(`${p.id}:${page}`) || '';
    const sectionLabel = item.event ? (item.event.question || item.event.quote || '待解疑问') : '';
    const rect = item.anchor?.rects?.[0] || { x: 0, y: 0, w: 1, h: 1 };
    const created = pinWholePage({ paper: p, page, imageDataUrl: cached, sectionLabel, rect });
    if (!cached && created) {
      ensureCachedPageThumb(paperSnap.id, page).then(url => {
        if (!url) return;
        const livePaper = paperById(paperSnap.id);
        if (!livePaper) return;
        if (getPipCards().some(c => c.id === created.id && c.paperId === paperSnap.id)) {
          pinWholePage({ paper: livePaper, page, imageDataUrl: url, sectionLabel, rect });
        }
      });
    }
  } else {
    pinReviewCard({ paper: p });
  }
  if (!document.body.classList.contains('route-read')) {
    const targetPaperId = store.state.current?.paperId || p.id;
    location.hash = '#/read/' + encodeURIComponent(targetPaperId);
  }
}

function openSelectedInSplit(item) {
  const p = item.paper || (item.paperId ? paperById(item.paperId) : null);
  if (!p) return executeItem(item);
  const page = item.page || p.readerPos?.page || 1;
  closeCommandPalette();
  writeV4Prefs({ splitPaperId: p.id, splitPage: page });
  if (document.body.classList.contains('route-read') && externalHandlers.onTriggerSplit) {
    externalHandlers.onTriggerSplit(p.id, page);
  } else {
    const leftId = (store.state.current?.paperId && store.state.current.paperId !== p.id)
      ? store.state.current.paperId
      : (store.state.papers.find(x => x.id !== p.id)?.id || p.id);
    window.__v4PendingSplit = { paperId: p.id, page };
    location.hash = '#/read/' + encodeURIComponent(leftId);
  }
}

function executeItem(item) {
  closeCommandPalette();
  if (item.group === 'actions') {
    switch (item.actionId) {
      case 'import-pdf':
        $('#fileInput')?.click();
        return;
      case 'import-id':
        importByIdentifierModal();
        return;
      case 'pip-crop': {
        if (document.body.classList.contains('route-read') && externalHandlers.onTriggerPipCrop) {
          externalHandlers.onTriggerPipCrop();
        } else {
          const pid = item.paperId || store.state.papers[0]?.id;
          if (pid) {
            window.__v4PendingPipCrop = true;
            location.hash = '#/read/' + encodeURIComponent(pid);
          } else toast('请先导入一篇 PDF 文献');
        }
        return;
      }
      case 'split-view': {
        if (document.body.classList.contains('route-read') && externalHandlers.onTriggerSplit) {
          externalHandlers.onTriggerSplit();
        } else {
          const pid = item.paperId || store.state.papers[0]?.id;
          if (pid) {
            window.__v4PendingSplit = { paperId: null, page: null };
            location.hash = '#/read/' + encodeURIComponent(pid);
          } else toast('请先导入一篇 PDF 文献');
        }
        return;
      }
      case 'open-split-pair': {
        writeV4Prefs({ splitPaperId: item.rightPaperId, splitPage: item.rightPage });
        window.__v4PendingSplit = { paperId: item.rightPaperId, page: item.rightPage };
        const nextHash = `#/read/${encodeURIComponent(item.leftPaperId)}/page/${item.leftPage}`;
        if (location.hash === nextHash) window.dispatchEvent(new Event('hashchange'));
        else location.hash = nextHash;
        return;
      }
      case 'view-kanban':
        writeV4Prefs({ boardMode: 'kanban' });
        if (location.hash.startsWith('#/library') || location.hash === '#/home' || !location.hash) {
          window.dispatchEvent(new CustomEvent('v4:board-mode', { detail: 'kanban' }));
        } else {
          location.hash = '#/library';
        }
        return;
      case 'view-list':
        writeV4Prefs({ boardMode: 'list' });
        if (location.hash.startsWith('#/library') || location.hash === '#/home' || !location.hash) {
          window.dispatchEvent(new CustomEvent('v4:board-mode', { detail: 'list' }));
        } else {
          location.hash = '#/library';
        }
        return;
      case 'view-matrix':
        writeV4Prefs({ knowledgeMode: 'matrix' });
        if (location.hash.startsWith('#/knowledge')) {
          window.dispatchEvent(new CustomEvent('v4:knowledge-mode', { detail: 'matrix' }));
        } else {
          location.hash = '#/knowledge';
        }
        return;
      case 'toggle-theme':
        $('#themeBtn')?.click();
        return;
      case 'backup-settings':
        location.hash = '#/settings';
        return;
    }
  }
  if (item.href) {
    if (location.hash === item.href) window.dispatchEvent(new Event('hashchange'));
    else location.hash = item.href;
  }
}
