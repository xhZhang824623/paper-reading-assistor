// ④ 双纸无框并排分屏（Split View · ⌘⇧S）：支持同篇「左滚正文 + 右锁图表页」与跨篇「左篇论文 + 右篇论文」实体棉纸并排对照！

import { store, paperById } from '../state/store.js';
import { dbGet } from '../state/db.js';
import { $, html, render, esc, raw, toast } from './dom.js';
import { PdfView } from './pdfview.js';
import { icon } from './icons.js';
import { DEMO_TEXT } from '../data/demo-paper.js';
import { paragraphize } from '../domain/anchors.js';
import { shortPaperChipLabel, writeV4Prefs, readV4Prefs } from './v4-state.js';

export function createSplitReader({ host, primaryPaper, getPrimaryPage, onSwapToPrimary, onClose }) {
  let active = false;
  let pdf = null;
  let currentPaperId = null;
  let currentPage = 1;
  let loadToken = 0;

  function destroyPdf() {
    if (pdf) {
      try { pdf.destroy(); } catch {}
      pdf = null;
    }
  }

  async function open(targetPaperId = null, targetPage = null) {
    const papers = store.state.papers || [];
    if (!papers.length) return;
    const prefs = readV4Prefs();
    const resolvedId = (targetPaperId && paperById(targetPaperId))
      ? targetPaperId
      : (prefs.splitPaperId && paperById(prefs.splitPaperId))
        ? prefs.splitPaperId
        : primaryPaper().id;

    const p = paperById(resolvedId) || primaryPaper();
    const resolvedPage = targetPage
      || (p.id === primaryPaper().id ? Math.min((getPrimaryPage() || 1) + 1, 999) : (p.readerPos?.page || 1));

    active = true;
    currentPaperId = p.id;
    currentPage = Math.max(1, Number(resolvedPage) || 1);
    writeV4Prefs({ splitPaperId: currentPaperId, splitPage: currentPage });
    host.hidden = false;
    await mountContent();
  }

  function close() {
    active = false;
    loadToken++;
    destroyPdf();
    host.hidden = true;
    host.innerHTML = '';
    onClose?.();
  }

  function isOpen() {
    return active;
  }

  async function mountContent() {
    const myToken = ++loadToken;
    destroyPdf();
    const p = paperById(currentPaperId) || primaryPaper();
    if (!p) return;
    const papers = store.state.papers || [];
    const notes = (store.state.notes || []).filter(n => n.paperId === p.id);

    render(host, html`<div class="split-pane-shell">
      <div class="split-island-bar">
        <span class="split-badge">右纸对照</span>
        <select id="splitPaperSelect" class="split-paper-select" aria-label="选择右分屏对照论文">
          ${papers.map(item => html`<option value="${item.id}" ${item.id === p.id ? 'selected' : ''}>${item.id === primaryPaper().id ? '本篇对照 · ' : ''}${shortPaperChipLabel(item, 28)}</option>`)}
        </select>
        <div class="split-pager" id="splitPager" ${p.hasPdf && !p.demo ? '' : 'hidden'}>
          <button type="button" class="island-icon-btn" id="splitPrev" title="上一页">${icon('prev', 13)}</button>
          <input id="splitPageInput" class="split-page-input" inputmode="numeric" value="${currentPage}" aria-label="右分屏页码">
          <span class="island-sep-slash">/</span>
          <span id="splitPageTotal" class="tabular">?</span>
          <button type="button" class="island-icon-btn" id="splitNext" title="下一页">${icon('next', 13)}</button>
        </div>
        <button type="button" class="island-icon-btn" id="splitSwapBtn" title="在主视图打开此论文">${icon('external', 13)}</button>
        <button type="button" class="island-icon-btn" id="splitCloseBtn" title="关闭双纸并排分屏 (⌘⇧S)" aria-label="关闭分屏">${icon('close', 14)}</button>
      </div>
      <div class="doc split-doc" id="splitDoc"></div>
    </div>`);

    const docEl = $('#splitDoc', host);
    $('#splitCloseBtn', host).onclick = close;
    $('#splitSwapBtn', host).onclick = () => {
      if (p.id !== primaryPaper().id) onSwapToPrimary?.(p.id, currentPage);
      else toast('当前已是同一篇论文的左右分屏对照');
    };
    $('#splitPaperSelect', host).onchange = async e => {
      currentPaperId = e.target.value;
      const nextP = paperById(currentPaperId);
      currentPage = nextP?.readerPos?.page || 1;
      writeV4Prefs({ splitPaperId: currentPaperId, splitPage: currentPage });
      await mountContent();
    };

    if (p.hasPdf && !p.demo) {
      render(docEl, html`<div class="doc-status"><span>正在加载对照 PDF…</span></div>`);
      let blob = null;
      try { blob = await dbGet(p.id); } catch {}
      if (myToken !== loadToken || !active) return;
      if (!blob) {
        render(docEl, html`<div class="doc-paste"><div class="empty">该论文在本机尚无 PDF 文件缓存。</div></div>`);
        return;
      }
      const updateSplitPager = inst => {
        if (!inst) return;
        currentPage = inst.current;
        writeV4Prefs({ splitPage: currentPage });
        const inp = $('#splitPageInput', host);
        const tot = $('#splitPageTotal', host);
        const prev = $('#splitPrev', host);
        const next = $('#splitNext', host);
        if (inp) inp.value = String(inst.current);
        if (tot) tot.textContent = String(inst.pageCount);
        if (prev) prev.disabled = inst.current <= 1;
        if (next) next.disabled = inst.current >= inst.pageCount;
      };

      pdf = new PdfView(docEl, {
        onPageChange: () => updateSplitPager(pdf),
      });
      await pdf.load(blob, { zoom: 'auto', page: currentPage });
      if (myToken !== loadToken || !active) {
        destroyPdf();
        return;
      }
      const target = Math.min(Math.max(1, currentPage), pdf.pageCount);
      if (target !== pdf.current) pdf.goTo(target);
      pdf.setHighlights(notes);
      docEl.classList.toggle('pdf-dark-page', $('#doc')?.classList.contains('pdf-dark-page') || false);
      updateSplitPager(pdf);

      $('#splitPrev', host).onclick = () => pdf && pdf.goTo(Math.max(1, pdf.current - 1));
      $('#splitNext', host).onclick = () => pdf && pdf.goTo(Math.min(pdf.pageCount, pdf.current + 1));
      const inp = $('#splitPageInput', host);
      inp.onchange = e => {
        const n = Number(e.target.value);
        if (pdf && Number.isInteger(n) && n >= 1 && n <= pdf.pageCount) pdf.goTo(n);
        else updateSplitPager(pdf);
      };
    } else {
      const txt = p.excerptText || (p.demo ? DEMO_TEXT : '');
      const { paragraphs } = paragraphize(txt);
      docEl.classList.add('text-mode');
      render(docEl, txt
        ? html`<article class="article">${raw(paragraphs.map(pr => `<p>${esc(pr.text)}</p>`).join(''))}</article>`
        : html`<div class="doc-paste"><div class="empty">该论文暂无本地 PDF 或粘贴原文。</div></div>`);
    }
  }

  return {
    open,
    close,
    isOpen,
    toggle(paperId = null, page = null) {
      if (active && !paperId) close();
      else open(paperId, page);
    },
    syncNightMode(dark) {
      $('#splitDoc', host)?.classList.toggle('pdf-dark-page', !!dark);
    },
    destroy() {
      active = false;
      loadToken++;
      destroyPdf();
    },
  };
}
