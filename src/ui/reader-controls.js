import { $, html } from './dom.js';
import { PAPER_STATUS } from '../state/schema.js';
import { icon } from './icons.js';

export function readerHeader(paper) {
  return html`    <div class="reader-bar">
      <div class="reader-name">
        <a class="btn btn-ghost reader-back-link" href="#/library" title="回到论文库" aria-label="回到论文库">${icon('back', 16)}<span>论文库</span></a>
        <button class="title" id="rTitle" title="${paper.title} · 点击编辑题录信息">
          <span class="r-title-text">${paper.title}</span>
          <small>${PAPER_STATUS[paper.status]}${paper.demo ? ' · 教学示例' : ''}${paper.noAI ? ' · 不发 AI' : ''}</small>
        </button>
        <button id="backBtn" class="btn btn-sm" hidden></button>
      </div>
      <div class="reader-actions">
        <button class="btn btn-ghost" id="nightBtn" aria-pressed="false" title="PDF 夜间反色" aria-label="PDF 夜间反色" hidden>${icon('moon', 15)}</button>
        <button class="btn btn-ghost" id="focusBtn" title="专注模式（F）" aria-label="专注模式" aria-pressed="false">${icon('focus', 15)}<span>专注</span></button>
        <button id="assistantRail" class="btn btn-ghost" aria-controls="assistant" title="批注、复盘与讨论面板">${icon('panel', 15)}<span>批注</span></button>
        <details class="menu-wrap" id="readMore">
          <summary class="btn btn-ghost" title="更多阅读工具" aria-label="更多阅读工具">${icon('more', 16)}<span>更多</span></summary>
          <div class="menu">
            <button id="regionBtn" title="框选图、表或公式，截图发给模型（快捷键 I）" aria-pressed="false">截图提问</button>
            ${paper.demo ? '' : html`<span class="row trans-ctl"><button id="transBtn" title="翻译全文，逐页对照，译文保存在本机">全文翻译</button><button id="transStop" hidden>停止</button><button id="transMenu" hidden>译文选项</button></span>`}
            <button id="openReviewTab">论文复盘抽屉</button>
            <button id="editMeta">编辑论文题录</button>
            <button id="endBtn">结束阅读并复盘</button>
          </div>
        </details>
      </div>
    </div>
`;
}

export function pageControls() {
  return html`      <div class="page-controls" id="controls" hidden>
        <div id="pdfTools" hidden>
          <button class="btn btn-ghost btn-sm" id="outlineBtn" aria-controls="outlinePanel" aria-expanded="false" title="目录" aria-label="目录">${icon('list', 15)}<span>目录</span></button>
          <button class="btn btn-ghost btn-sm" id="searchBtn" aria-controls="searchPanel" aria-expanded="false" title="搜索全文 (Ctrl / ⌘ + F)" aria-label="搜索全文">${icon('search', 15)}<span>搜索</span></button>
        </div>
        <div class="pager" id="pager" hidden>
          <button class="icon-btn" id="prevPage" aria-label="上一页" title="上一页">${icon('prev', 15)}</button>
          <input id="pageInput" inputmode="numeric" autocomplete="off" value="1" aria-label="页码">
          <span class="pager-sep">/</span><span id="pageTotal">?</span>
          <button class="icon-btn" id="nextPage" aria-label="下一页" title="下一页">${icon('next', 15)}</button>
        </div>
        <div class="zoom-tools">
          <button class="icon-btn" data-zoom="-1" title="缩小" aria-label="缩小">${icon('minus', 14)}</button>
          <button class="btn btn-ghost btn-sm" data-zoom="auto" title="恢复自动缩放" id="zoomLabel">自动</button>
          <button class="icon-btn" data-zoom="1" title="放大" aria-label="放大">${icon('plus', 14)}</button>
          <button class="btn btn-ghost btn-sm" data-zoom="fit" title="适应宽度" aria-label="适应宽度">${icon('fit', 15)}<span>适宽</span></button>
        </div>
      </div>
`;
}

export function updatePager(pdf) {
  $('#pageInput').value = pdf.current;
  $('#prevPage').disabled = pdf.current <= 1;
  $('#nextPage').disabled = pdf.current >= pdf.pageCount;
}

export function updateZoomLabel(pdf) {
  const el = $('#zoomLabel');
  if (el && pdf) {
    el.textContent = Math.round(pdf.scale * 100) + '%';
    el.setAttribute('aria-pressed', String(pdf.zoom === 'auto'));
    $('[data-zoom="fit"]').setAttribute('aria-pressed', String(pdf.zoom === 'fit'));
  }
}

export function bindPaging(getPdf, savePosition) {
  $('#prevPage').onclick = () => getPdf().goTo(getPdf().current - 1);
  $('#nextPage').onclick = () => getPdf().goTo(getPdf().current + 1);
  $('#controls').onclick = e => {
    const zoom = e.target.closest('[data-zoom]')?.dataset.zoom;
    if (!zoom || !getPdf()) return;
    if (zoom === 'auto' || zoom === 'fit') getPdf().setZoom(zoom);
    else getPdf().zoomStep(Number(zoom));
    savePosition();
  };
  $('#pageInput').onchange = e => {
    const n = Number(e.target.value);
    if (Number.isInteger(n) && getPdf() && n >= 1 && n <= getPdf().pageCount) getPdf().goTo(n);
    else if (getPdf()) updatePager(getPdf());
  };
  $('#pageInput').onkeydown = e => {
    if (e.key !== 'Enter' || !getPdf()) return;
    // Pressing Enter on the existing value does not fire a change event.
    if (Number(e.target.value) === getPdf().current) getPdf().goTo(getPdf().current);
    e.target.blur();
  };
}
