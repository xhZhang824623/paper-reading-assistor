// ② 顶部可展开「灵动阅读胶囊岛（Dynamic Reading Island + 页面胶片缩略轴）」
// 废除全宽死板顶栏与底栏：默认紧凑悬浮展示多篇已开论文秒切胶囊、章节/页码、缩放、框选钉图与双纸分屏；
// 点击胶片按钮或按 G 平滑向下展开横向全篇页面胶片缩略轴（标注高亮/疑问/PiP 钉卡圆点，支持一键整页钉为小窗与点击跳页）。

import { $, $$, html, render } from './dom.js';
import { PAPER_STATUS } from '../state/schema.js';
import { store } from '../state/store.js';
import { icon } from './icons.js';
import { shortPaperChipLabel } from './v4-state.js';

export function recentSiblingPapers(activePaperId, maxCount = 3) {
  const all = store.state.papers || [];
  const active = all.find(p => p.id === activePaperId);
  const others = all
    .filter(p => p.id !== activePaperId && (p.lastOpenedAt || !p.demo))
    .sort((a, b) => (b.lastOpenedAt || b.createdAt || '').localeCompare(a.lastOpenedAt || a.createdAt || ''))
    .slice(0, Math.max(0, maxCount - 1));
  return active ? [active, ...others] : others;
}

export function readerHeader(paper, { filmstripOpen = false } = {}) {
  const tabs = recentSiblingPapers(paper.id, 3);
  const authorPrefix = (() => {
    const rawAuthors = String(paper.authors || '').trim();
    const first = rawAuthors ? rawAuthors.split(/[,;，；&]|and\s+/i)[0].trim().split(/\s+/).at(-1) || '' : '';
    if (!first) return '';
    const yr = /^\d{4}$/.test(String(paper.year || '').trim()) ? `'${String(paper.year).trim().slice(2)}` : '';
    return [first, yr].filter(Boolean).join(' ');
  })();

  return html`<header class="dynamic-island ${filmstripOpen ? 'is-expanded' : ''}" id="dynamicIsland" aria-label="灵动阅读胶囊岛">
    <div class="island-bar reader-bar">
      <div class="island-left reader-name">
        <a class="island-icon-btn reader-back-link" href="#/library" title="回到阅读流看板" aria-label="回到论文库">${icon('back', 15)}</a>
        <div class="island-papers" role="tablist" aria-label="最近打开的文献快速切换">
          <button
            type="button"
            class="island-paper-pill active title"
            id="rTitle"
            title="${paper.title} · ${PAPER_STATUS[paper.status]}（点击编辑题录）">
            <i class="island-active-dot" aria-hidden="true"></i>
            <span class="r-title-text">${authorPrefix ? authorPrefix + ' · ' : ''}${paper.title}</span>
            <small class="sr-only">${PAPER_STATUS[paper.status]}${paper.demo ? ' · 教学示例' : ''}${paper.noAI ? ' · 不发 AI' : ''}</small>
          </button>
          ${tabs.slice(1, 3).map(sib => html`
            <button
              type="button"
              class="island-paper-pill sibling"
              data-switch-paper="${sib.id}"
              title="秒切至：${sib.title}">
              <span class="island-sib-text">${shortPaperChipLabel(sib, 15)}</span>
            </button>
          `)}
        </div>
        <button type="button" id="backBtn" class="island-back-jump" hidden></button>
      </div>

      <div class="island-right reader-actions">
        <div class="island-pager-wrap" id="controls" hidden>
          <span class="island-section-tag" id="islandSection" hidden></span>
          <div class="pager island-pager" id="pager" hidden>
            <button type="button" class="island-icon-btn" id="prevPage" aria-label="上一页" title="上一页">${icon('prev', 14)}</button>
            <span class="island-p-prefix">P.</span>
            <input id="pageInput" inputmode="numeric" autocomplete="off" value="1" aria-label="页码">
            <span class="pager-sep">/</span>
            <span id="pageTotal">?</span>
            <button type="button" class="island-icon-btn" id="nextPage" aria-label="下一页" title="下一页">${icon('next', 14)}</button>
          </div>
          <button
            type="button"
            class="island-chip-btn"
            id="filmstripToggle"
            aria-expanded="${String(filmstripOpen)}"
            aria-controls="filmstripTray"
            title="展开 / 收起页面胶片缩略轴 (G)">
            ${icon('film', 14)}<span class="island-btn-label">胶片</span>
          </button>
          <div class="zoom-tools island-zoom">
            <button type="button" class="island-icon-btn" data-zoom="-1" title="缩小" aria-label="缩小">${icon('minus', 13)}</button>
            <button type="button" class="island-zoom-label" data-zoom="auto" title="恢复自动缩放" id="zoomLabel">100%</button>
            <button type="button" class="island-icon-btn" data-zoom="1" title="放大" aria-label="放大">${icon('plus', 13)}</button>
            <button type="button" class="island-icon-btn" data-zoom="fit" title="适应宽度" aria-label="适应宽度">${icon('fit', 13)}</button>
          </div>
        </div>

        <div class="island-tools" id="pdfTools">
          <button
            type="button"
            class="island-chip-btn"
            id="pipCropBtn"
            aria-pressed="false"
            title="框选图表/公式钉为画中画自由悬浮卡 (快捷键 P)">
            ${icon('pin', 13)}<span class="island-btn-label">钉图</span>
          </button>
          <button
            type="button"
            class="island-chip-btn"
            id="splitViewBtn"
            aria-pressed="false"
            title="双纸无框并排分屏对照 (⌘⇧S)">
            ${icon('split', 14)}<span class="island-btn-label">分屏</span>
          </button>
          <button
            type="button"
            class="island-icon-btn"
            id="outlineBtn"
            aria-controls="outlinePanel"
            aria-expanded="false"
            title="悬浮目录大纲抽屉"
            aria-label="目录">${icon('list', 15)}</button>
          <button
            type="button"
            class="island-chip-btn"
            id="assistantRail"
            aria-controls="assistant"
            aria-expanded="false"
            title="悬浮批注 / 复盘 / AI 讨论抽屉 (⌘\)">
            ${icon('panel', 14)}<span class="island-btn-label">批注</span>
          </button>
          <button
            type="button"
            class="island-icon-btn"
            id="nightBtn"
            aria-pressed="false"
            title="PDF 夜间护眼反色"
            aria-label="PDF 夜间反色"
            hidden>${icon('moon', 14)}</button>
          <button
            type="button"
            class="island-icon-btn"
            id="focusBtn"
            title="沉浸专注模式 (F)"
            aria-label="专注模式"
            aria-pressed="false">${icon('focus', 14)}</button>

          <details class="menu-wrap island-more" id="readMore">
            <summary class="island-icon-btn" title="更多阅读与翻译工具" aria-label="更多阅读工具">${icon('more', 15)}</summary>
            <div class="menu island-dropdown">
              <button type="button" id="pinReviewBtn">⚲ 弹出悬浮复盘便签卡</button>
              <button type="button" id="searchBtn" aria-controls="searchPanel" aria-expanded="false">搜索全文 (⌘F)</button>
              <button type="button" id="regionBtn" title="框选图、表或公式，截图发给模型（快捷键 I）" aria-pressed="false">截图发给 AI 提问 (I)</button>
              ${paper.demo ? '' : html`<span class="row trans-ctl"><button type="button" id="transBtn" title="翻译全文，逐页对照，译文保存在本机">全文翻译</button><button type="button" id="transStop" hidden>停止</button><button type="button" id="transMenu" hidden>译文选项</button></span>`}
              <button type="button" id="openReviewTab">打开复盘抽屉</button>
              <button type="button" id="editMeta">编辑论文题录</button>
              <button type="button" id="endBtn">结束本次阅读…</button>
            </div>
          </details>

          <button type="button" class="island-kbd-btn" id="islandCmdBtn" title="呼出 ⌘K 双栏实时预览命令中枢" aria-label="全局命令 ⌘K">⌘K</button>
        </div>
      </div>
    </div>

    <!-- 展开态：横向全篇页面胶片缩略轴（Page Filmstrip Scrubber） -->
    <div class="filmstrip-tray" id="filmstripTray" ${filmstripOpen ? '' : 'hidden'} aria-label="页面胶片缩略轴">
      <div class="filmstrip-track" id="filmstripTrack"></div>
    </div>
  </header>`;
}

export function pageControls() {
  // Integrated into the Top Dynamic Reading Island; no heavy bottom bar needed.
  return html``;
}

export function scrollFilmstripToPage(pageNum) {
  const track = $('#filmstripTrack');
  const tray = $('#filmstripTray');
  if (!track || !tray || tray.hidden || !track.clientWidth) return;
  const card = track.querySelector(`[data-film-page="${pageNum}"]`);
  if (!card) return;
  const cardLeft = card.offsetLeft;
  const cardRight = cardLeft + card.offsetWidth;
  const viewLeft = track.scrollLeft;
  const viewRight = viewLeft + track.clientWidth;
  const pad = 48;
  if (cardLeft < viewLeft + pad || cardRight > viewRight - pad) {
    track.scrollLeft = Math.max(0, Math.round(cardLeft - (track.clientWidth - card.offsetWidth) / 2));
  }
}

export function updatePager(pdf) {
  if (!pdf) return;
  const input = $('#pageInput');
  if (input) input.value = pdf.current;
  const prev = $('#prevPage');
  const next = $('#nextPage');
  if (prev) prev.disabled = pdf.current <= 1;
  if (next) next.disabled = pdf.current >= pdf.pageCount;
  $$('.filmstrip-card').forEach(card => {
    const isCur = Number(card.dataset.filmPage) === pdf.current;
    card.classList.toggle('is-current', isCur);
    if (isCur) card.setAttribute('aria-current', 'page');
    else card.removeAttribute('aria-current');
  });
  scrollFilmstripToPage(pdf.current);
}

export function updateZoomLabel(pdf) {
  const el = $('#zoomLabel');
  if (el && pdf) {
    el.textContent = Math.round(pdf.scale * 100) + '%';
    el.setAttribute('aria-pressed', String(pdf.zoom === 'auto'));
    $('[data-zoom="fit"]')?.setAttribute('aria-pressed', String(pdf.zoom === 'fit'));
  }
}

export function renderFilmstripCards({ pdf, notes = [], unclearEvents = [], pinnedPages = new Set(), sectionByPage = new Map(), thumbCache = new Map() }) {
  const track = $('#filmstripTrack');
  if (!track || !pdf) return;
  const notePages = new Set();
  const questionPages = new Set();
  for (const n of notes) {
    const start = n.anchor?.page;
    const end = n.anchor?.endPage || start;
    if (!start) continue;
    for (let p = start; p <= end; p++) {
      if (n.type === 'question' && !n.resolved) questionPages.add(p);
      else notePages.add(p);
    }
  }
  for (const ev of unclearEvents) {
    const p = ev?.anchor?.page;
    if (p) questionPages.add(p);
  }

  const items = [];
  for (let num = 1; num <= pdf.pageCount; num++) {
    const pCode = `P.${String(num).padStart(2, '0')}`;
    const sec = sectionByPage.get(num) || (num === 1 ? 'Title' : num === pdf.pageCount ? 'Refs' : '');
    const hasQ = questionPages.has(num);
    const hasN = notePages.has(num);
    const hasP = pinnedPages.has(num);
    const isCur = pdf.current === num;
    const thumb = thumbCache.get(num) || '';

    items.push(html`<div
      class="filmstrip-card ${isCur ? 'is-current' : ''}"
      role="button"
      tabindex="0"
      data-film-page="${num}"
      aria-current="${isCur ? 'page' : 'false'}"
      title="跳转到第 ${num} 页${sec ? ' · ' + sec : ''}">
      <div class="film-top">
        <span class="film-pnum tabular">${pCode}</span>
        <button
          type="button"
          class="film-pin-btn ${hasP ? 'is-pinned' : ''}"
          data-pin-page="${num}"
          title="将 ${pCode} 整页钉为画中画小窗"
          aria-label="将第 ${num} 页钉为悬浮小窗">⚲</button>
      </div>
      ${thumb ? html`<div class="film-thumb-wrap"><img class="film-thumb" src="${thumb}" alt="${pCode}"></div>` : ''}
      <div class="film-foot">
        <span class="film-sec truncate">${sec || 'Page ' + num}</span>
        <span class="film-dots" aria-hidden="true">
          ${hasQ ? html`<i class="film-dot dot-question" title="含待解疑问"></i>` : ''}
          ${hasN ? html`<i class="film-dot dot-note" title="含高亮或随笔"></i>` : ''}
          ${hasP ? html`<i class="film-dot dot-pip" title="已钉在画中画小窗"></i>` : ''}
        </span>
      </div>
    </div>`);
  }
  render(track, items);
}

export function bindPaging(getPdf, savePosition) {
  const prev = $('#prevPage');
  const next = $('#nextPage');
  if (prev) prev.onclick = () => getPdf() && getPdf().goTo(Math.max(1, getPdf().current - 1));
  if (next) next.onclick = () => getPdf() && getPdf().goTo(Math.min(getPdf().pageCount, getPdf().current + 1));
  const controls = $('#controls');
  if (controls) {
    controls.onclick = e => {
      const zoom = e.target.closest('[data-zoom]')?.dataset.zoom;
      if (!zoom || !getPdf()) return;
      if (zoom === 'auto' || zoom === 'fit') getPdf().setZoom(zoom);
      else getPdf().zoomStep(Number(zoom));
      savePosition();
    };
  }
  const pageInput = $('#pageInput');
  if (pageInput) {
    pageInput.onchange = e => {
      const n = Number(e.target.value);
      if (Number.isInteger(n) && getPdf() && n >= 1 && n <= getPdf().pageCount) getPdf().goTo(n);
      else if (getPdf()) updatePager(getPdf());
    };
    pageInput.onkeydown = e => {
      if (e.key !== 'Enter' || !getPdf()) return;
      if (Number(e.target.value) === getPdf().current) getPdf().goTo(getPdf().current);
      e.target.blur();
    };
  }
}
