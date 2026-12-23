// ④ 双纸无框并排分屏（Split View · ⌘⇧S）：支持同篇「左滚正文 + 右锁图表页」与跨篇「左篇论文 + 右篇论文」实体棉纸并排对照！
// 统一 Promise 契约 + splitReqId 局部 PdfView 实例代际隔离 + 损坏 PDF 优雅错误提示卡（可切换文献、重试或一键关闭）。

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
  let activePdf = null;
  let currentPaperId = null;
  let currentPage = 1;
  let splitReqId = 0;

  function destroyActivePdf() {
    if (activePdf) {
      const prev = activePdf;
      activePdf = null;
      try { prev.destroy(); } catch {}
    }
  }

  async function open(targetPaperId = null, targetPage = null) {
    const papers = store.state.papers || [];
    if (!papers.length) return false;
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
    return active;
  }

  async function close() {
    active = false;
    splitReqId++;
    destroyActivePdf();
    host.hidden = true;
    host.innerHTML = '';
    onClose?.();
    return false;
  }

  function isOpen() {
    return active;
  }

  async function mountContent() {
    const reqId = ++splitReqId;
    destroyActivePdf();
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
          <button type="button" class="island-icon-btn" id="splitPrev" title="上一页" aria-label="右分屏上一页">${icon('prev', 13)}</button>
          <input id="splitPageInput" class="split-page-input" inputmode="numeric" value="${currentPage}" aria-label="右分屏页码">
          <span class="island-sep-slash">/</span>
          <span id="splitPageTotal" class="tabular">?</span>
          <button type="button" class="island-icon-btn" id="splitNext" title="下一页" aria-label="右分屏下一页">${icon('next', 13)}</button>
        </div>
        <button type="button" class="island-icon-btn" id="splitSwapBtn" title="在主视图打开此论文" aria-label="在主视图打开">${icon('external', 13)}</button>
        <button type="button" class="island-icon-btn" id="splitCloseBtn" title="关闭双纸并排分屏 (⌘⇧S)" aria-label="关闭分屏">${icon('close', 14)}</button>
      </div>
      <div class="doc split-doc" id="splitDoc"></div>
    </div>`);

    const docEl = $('#splitDoc', host);
    $('#splitCloseBtn', host).onclick = () => { close(); };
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

    const setPagerErrorState = () => {
      const tot = $('#splitPageTotal', host);
      const prev = $('#splitPrev', host);
      const next = $('#splitNext', host);
      const inp = $('#splitPageInput', host);
      if (tot) tot.textContent = '—';
      if (prev) prev.disabled = true;
      if (next) next.disabled = true;
      if (inp) inp.disabled = true;
    };

    const renderSplitError = message => {
      setPagerErrorState();
      render(docEl, html`<div class="doc-paste split-error-wrap">
        <div class="empty split-error-card" role="alert">
          <strong>无法加载该对照 PDF</strong>
          <p class="small muted" style="margin:6px 0 12px">${message}</p>
          <div class="row" style="justify-content:center;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn btn-sm btn-primary" data-split-retry>重试加载</button>
            <button type="button" class="btn btn-sm" data-split-err-close>关闭分屏</button>
          </div>
        </div>
      </div>`);
      $('[data-split-retry]', docEl)?.addEventListener('click', () => { mountContent(); });
      $('[data-split-err-close]', docEl)?.addEventListener('click', () => { close(); });
    };

    if (p.hasPdf && !p.demo) {
      render(docEl, html`<div class="doc-status"><span>正在加载对照 PDF…</span></div>`);
      let blob = null;
      try {
        blob = await dbGet(p.id);
      } catch (err) {
        if (reqId !== splitReqId || !active) return;
        renderSplitError('读取本地 PDF 缓存失败：' + (err?.message || '存储读取异常'));
        return;
      }
      if (reqId !== splitReqId || !active) return;
      if (!blob) {
        renderSplitError('该论文在本机尚无 PDF 文件缓存，可从上方下拉框切换其他文献对照。');
        return;
      }

      const updateSplitPager = inst => {
        if (!inst || reqId !== splitReqId || !active || activePdf !== inst) return;
        currentPage = inst.current;
        writeV4Prefs({ splitPage: currentPage });
        const inp = $('#splitPageInput', host);
        const tot = $('#splitPageTotal', host);
        const prev = $('#splitPrev', host);
        const next = $('#splitNext', host);
        if (inp) {
          inp.disabled = false;
          inp.value = String(inst.current);
        }
        if (tot) tot.textContent = String(inst.pageCount);
        if (prev) prev.disabled = inst.current <= 1;
        if (next) next.disabled = inst.current >= inst.pageCount;
      };

      // Request-local PdfView instance: if superseded while awaiting load(), it ONLY destroys itself!
      const localPdf = new PdfView(docEl, {
        onPageChange: () => updateSplitPager(localPdf),
      });
      activePdf = localPdf;

      try {
        await localPdf.load(blob, { zoom: 'auto', page: currentPage });
      } catch (err) {
        try { localPdf.destroy(); } catch {}
        if (activePdf === localPdf) activePdf = null;
        if (reqId !== splitReqId || !active) return;
        const reason = err && err.message ? String(err.message).slice(0, 140) : 'PDF 文件已损坏或格式无效';
        renderSplitError(`PDF 解析失败（${reason}）。你可在顶部切换其他论文对照、重试或关闭分屏。`);
        return;
      }

      if (reqId !== splitReqId || !active || activePdf !== localPdf) {
        try { localPdf.destroy(); } catch {}
        if (activePdf === localPdf) activePdf = null;
        return;
      }

      const target = Math.min(Math.max(1, currentPage), localPdf.pageCount);
      if (target !== localPdf.current) localPdf.goTo(target);
      localPdf.setHighlights(notes);
      docEl.classList.toggle('pdf-dark-page', $('#doc')?.classList.contains('pdf-dark-page') || false);
      updateSplitPager(localPdf);

      const prevBtn = $('#splitPrev', host);
      const nextBtn = $('#splitNext', host);
      const inp = $('#splitPageInput', host);
      if (prevBtn) prevBtn.onclick = () => {
        if (reqId === splitReqId && activePdf === localPdf) localPdf.goTo(Math.max(1, localPdf.current - 1));
      };
      if (nextBtn) nextBtn.onclick = () => {
        if (reqId === splitReqId && activePdf === localPdf) localPdf.goTo(Math.min(localPdf.pageCount, localPdf.current + 1));
      };
      if (inp) inp.onchange = e => {
        if (reqId !== splitReqId || activePdf !== localPdf) return;
        const n = Number(e.target.value);
        if (Number.isInteger(n) && n >= 1 && n <= localPdf.pageCount) localPdf.goTo(n);
        else updateSplitPager(localPdf);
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
    async toggle(paperId = null, page = null) {
      if (active && !paperId) return close();
      return open(paperId, page);
    },
    syncNightMode(dark) {
      $('#splitDoc', host)?.classList.toggle('pdf-dark-page', !!dark);
    },
    destroy() {
      active = false;
      splitReqId++;
      destroyActivePdf();
    },
  };
}
