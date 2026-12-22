import { icon } from './icons.js';
// Reader: PDF or text view on the left, assistant on the right, selection toolbar and popovers.
import { store, paperById } from '../state/store.js';
import { isSingleWordTerm } from '../domain/knowledge.js';
import { dbGet, dbGetTranslation, dbPutTranslation, dbDeleteTranslation } from '../state/db.js';
import { reflowLines, isPageMarker, extractSmartOutline } from '../domain/reflow.js';
import { textKey, translatable } from '../domain/translate.js';
import { translateParagraphs } from './translate.js';
import { aiReady } from '../ai/adapter.js';
import { newNote, newEvent, PAPER_STATUS } from '../state/schema.js';
import { $, $$, html, raw, esc, render, toast, modal, closeModal, choiceDialog, confirmDialog, markdownLite, debounce, fmtDateTime } from './dom.js';
import { PdfView } from './pdfview.js';
import { mountAssistant } from './assistant.js';
import { paragraphize, makeTextAnchor, resolveTextAnchor, marksForParagraph, segmentText, makePdfAnchor, locateQuote, dehyphenate,
  HIGHLIGHT_COLORS, highlightColorMeta, detectReferenceAt, findBibEntries, findCitingContexts, findTargetCaption, searchPage } from '../domain/anchors.js';
import { ensureSession, endSession, touchSession } from '../domain/session.js';
import { editKnowledgeModal } from './knowledge.js';
import { DEMO_TEXT } from '../data/demo-paper.js';
import { editPaperModal } from './paper-edit.js';
import { renderMath } from './math.js';
import { lookupWord, isSingleWord } from './dictionary.js';
import { addToVocab, findVocab, sentenceAround } from '../domain/vocab.js';
import { isShortPhrase } from '../ai/prompts.js';
import { newEvent as mkEvent } from '../state/schema.js';

let R = null;
const narrow = matchMedia('(max-width: 960px)');

const notesFor = id => store.state.notes.filter(n => n.paperId === id);
const textOf = paper => paper.excerptText || (paper.demo ? DEMO_TEXT : '');

export async function show(container, { id }) {
  const paper = paperById(id);
  if (!paper) { render(container, html`<div class="page"><div class="empty">找不到这篇论文。<a href="#/library">回到论文库</a></div></div>`); return; }
  const s = store.state;
  s.current.paperId = id;
  paper.lastOpenedAt = new Date().toISOString();
  if (paper.status === 'inbox') paper.status = 'reading';
  ensureSession(s, id);
  store.save();

  // PDF papers always open the PDF; the text view is only for papers that have no PDF (pasted text).
  R = { paper, container, view: paper.demo ? 'text' : paper.hasPdf ? 'pdf' : 'text', pdf: null, sel: null, focus: false, off: [], assistant: null, text: '', paras: [], textSource: 'none', pageParas: {}, history: [], tr: { map: {}, meta: null, running: null, loaded: false } };

  R.drawerOpen = false;
  R.position = paper.readerPos || (paper.readerPos = {});
  render(container, html`<div class="reader">
    <div class="reader-bar">
      <div class="reader-name">
        <a class="btn btn-ghost" href="#/library" title="回到论文库" aria-label="回到论文库">${icon('back', 19)}<span>论文库</span></a>
        <button class="title" id="rTitle" title="${paper.title} · 编辑论文信息">${paper.title}<small>${PAPER_STATUS[paper.status]}${paper.demo ? ' · 教学示例' : ''}${paper.noAI ? ' · 不发 AI' : ''}</small></button>
        <button id="backBtn" class="btn btn-sm" hidden></button>
      </div>
      <div class="page-controls">
        <div id="pdfTools" hidden>
          <button class="icon-btn" id="outlineBtn" aria-controls="outlinePanel" aria-expanded="false" title="目录" aria-label="目录">${icon('list')}</button>
          <button class="icon-btn" id="searchBtn" aria-controls="searchPanel" aria-expanded="false" title="搜索全文 (Ctrl / ⌘ + F)" aria-label="搜索全文">${icon('search')}</button>
        </div>
        <div class="pager" id="pager" hidden>
          <button class="icon-btn" id="prevPage" aria-label="上一页" title="上一页">${icon('prev')}</button>
          <input id="pageInput" inputmode="numeric" autocomplete="off" value="1" aria-label="页码">
          <span>/</span><span id="pageTotal">?</span>
          <button class="icon-btn" id="nextPage" aria-label="下一页" title="下一页">${icon('next')}</button>
          <span class="tool-rule"></span>
          <button class="icon-btn" data-zoom="-1" title="缩小" aria-label="缩小">${icon('minus')}</button>
          <button class="btn btn-ghost" data-zoom="auto" title="恢复自动缩放" id="zoomLabel">自动</button>
          <button class="icon-btn" data-zoom="1" title="放大" aria-label="放大">${icon('plus')}</button>
          <button class="icon-btn" data-zoom="fit" title="适应宽度" aria-label="适应宽度">${icon('fit')}</button>
        </div>
      </div>
      <div class="reader-actions">
        <button class="icon-btn" id="nightBtn" aria-pressed="false" title="PDF 夜间反色" aria-label="PDF 夜间反色" hidden>${icon('moon')}</button>
        <button class="icon-btn" id="focusBtn" title="专注模式（F）" aria-label="专注模式" aria-pressed="false">${icon('focus')}</button>
        <button id="assistantRail" class="btn btn-ghost" aria-controls="assistant" title="笔记、讨论与知识">${icon('panel')}<span>笔记</span></button>
        <details class="menu-wrap" id="readMore">
          <summary class="icon-btn" title="更多阅读工具" aria-label="更多阅读工具">${icon('more', 20)}</summary>
          <div class="menu">
            <button id="regionBtn" title="框选图、表或公式，截图发给模型（快捷键 I）" aria-pressed="false">截图提问</button>
            ${paper.demo ? '' : html`<span class="row trans-ctl"><button id="transBtn" title="翻译全文，逐页对照，译文保存在本机">全文翻译</button><button id="transStop" hidden>停止</button><button id="transMenu" hidden>译文选项</button></span>`}
            <button id="editMeta">编辑论文信息</button>
            <button id="endBtn">结束阅读并复盘</button>
          </div>
        </details>
      </div>
    </div>
    <div class="reader-body">
      <div class="doc" id="doc"></div>
      <nav class="pdf-panel" id="outlinePanel" aria-label="目录" hidden>
        <div class="row-between"><strong id="outlineTitle">目录</strong><button class="icon-btn" aria-label="关闭目录" data-panel-close>×</button></div>
        <div id="outlineItems"></div>
      </nav>
      <div class="pdf-panel" id="searchPanel" role="search" hidden>
        <input type="search" id="searchInput" placeholder="搜索整篇 PDF" aria-label="搜索整篇 PDF">
        <span class="small muted" aria-live="polite" id="searchCount"></span>
        <button class="icon-btn" id="searchPrev" aria-label="上一个" title="上一个 (Shift + Enter)">↑</button>
        <button class="icon-btn" id="searchNext" aria-label="下一个" title="下一个 (Enter)">↓</button>
        <button class="icon-btn" data-panel-close aria-label="关闭搜索">×</button>
      </div>
      <div class="reader-divider" id="divider" role="separator" aria-orientation="vertical" tabindex="0" aria-label="调整助手宽度"></div>
      <aside class="assistant" id="assistant"></aside>
      <button id="drawerShade" aria-label="收起侧栏" tabindex="-1"></button>
    </div>
  </div>`);

  applyLayout();
  R.assistant = mountAssistant($('#assistant'), {
    paper,
    getSelection: () => R?.sel,
    clearSelection,
    hasPageScope: () => R?.view === 'pdf',
    getCurrentPage: () => R?.pdf?.current,
    getCurrentPageContext,
    getDocumentText: async () => {
      if (!R) return { text: '', source: '' };
      if (R.view === 'pdf' && R.pdf) return { text: await R.pdf.allText(), source: 'PDF 全文，' + R.pdf.pageCount + ' 页' };
      return { text: R.text || textOf(R.paper), source: '粘贴的文本' };
    },
    getPageImages: async progress => {
      const pdf = R?.pdf;
      if (!pdf) return [];
      const n = Math.min(pdf.pageCount, 30);
      const out = [];
      for (let i = 1; i <= n && !pdf.destroyed; i++) {
        if (progress) progress(i, n);
        out.push(await pdf.renderPageImage(i));
      }
      return out;
    },
    onToggle: toggleAssistant,
    onJump: jumpTo,
    onEditNote: n => noteEditor(n),
    onNotesChanged: refreshMarks,
    onRefresh: refreshMarkers,
  });
  wire();
  await showDoc();
  if (location.hash.endsWith('/paste')) pasteModal();
}

export async function destroy() {
  if (!R) return;
  savePosition.flush && savePosition.flush();
  clearTimeout(R.searchTimer);
  document.body.dataset.theme = store.state.settings.theme || 'light';
  for (const off of R.off) off();
  if (R.pdf) R.pdf.destroy();
  if (R.tr && R.tr.running) R.tr.running.abort();
  if (R.assistant) R.assistant.destroy();
  hideToolbar(); hidePopover();
  document.body.classList.remove('assistant-hidden', 'reader-focus', 'reader-resizing', 'region-mode');
  R = null;
}

function toggleAssistant(visible) {
  if (visible) { R.focus = false; setPanel(); }
  if (narrow.matches) R.drawerOpen = visible;
  else if (store.state.layout.assistantVisible !== visible) {
    store.state.layout.assistantVisible = visible;
    store.save();
  }
  applyLayout();
}

function applyLayout() {
  const l = store.state.layout;
  document.documentElement.style.setProperty('--assistant-w', Math.max(320, Math.min(760, l.assistantWidth || 440)) + 'px');
  const open = !R.focus && (narrow.matches ? R.drawerOpen : l.assistantVisible !== false);
  document.body.classList.toggle('assistant-hidden', !open);
  $('#assistantRail').setAttribute('aria-expanded', String(open));
  document.body.classList.toggle('reader-focus', !!(R && R.focus));
  const f = $('#focusBtn');
  f.title = R.focus ? '退出专注（F）' : '专注模式（F）';
  f.setAttribute('aria-pressed', String(R.focus));
}

async function getCurrentPageContext(page) {
  const pdf = R?.pdf;
  if (!pdf?.pageCount) return { text: '' };
  page = page || pdf.current;
  const first = Math.max(1, page - 1), last = Math.min(pdf.pageCount, page + 1);
  const parts = [];
  let hasText = false;
  for (let k = first; k <= last; k++) {
    const text = (await pdf.ensurePageText(k)).trim();
    if (pdf.destroyed) return { text: '' };
    if (text) hasText = true;
    if (text || k === page) parts.push(`[第 ${k} 页${k === page ? '（当前阅读页）' : ''}]\n${text || '（本页未提取到文字）'}`);
  }
  return { page, source: `第 ${page} 页 · 范围 ${first}–${last} 页`, text: hasText ? parts.join('\n\n') : '' };
}

// ---------- document views ----------
async function showDoc() {
  const doc = $('#doc');
  const paper = R.paper;
  if (R.pdf) { R.pdf.destroy(); R.pdf = null; }
  const rb = $('#regionBtn'); if (rb) rb.hidden = !(R.view === 'pdf' && paper.hasPdf);
  if (R.regionMode) setRegionMode(false);
  const pager = $('#pager');
  $('#pdfTools').hidden = true;
  R.assistant.updateContext();
  if (R.view === 'pdf' && paper.hasPdf) {
    doc.className = 'doc';
    render(doc, html`<div class="doc-status"><span>正在加载 PDF…</span></div>`);
    let blob = null;
    try { blob = await dbGet(paper.id); } catch (err) { console.error(err); }
    if (!R || R.paper !== paper || R.view !== 'pdf') return;
    if (!blob) {
      if (textOf(paper)) { R.view = 'text'; R.pdfMissing = true; return showDoc(); }
      render(doc, html`<div class="doc-paste"><div class="empty">这台浏览器里找不到这篇论文的 PDF（可能是清除过浏览器数据，或从备份恢复）。<br><button class="btn btn-primary" style="margin-top:10px" id="reimport">重新导入同一个 PDF</button><div class="hint" style="margin-top:6px">按文件哈希匹配，笔记和记录会自动关联。</div></div></div>`);
      $('#reimport').onclick = () => $('#fileInput').click();
      pager.hidden = true;
      return;
    }
    const pos = R.position;
    R.restoring = true;
    R.pdf = new PdfView(doc, {
      onPageChange: () => { updatePager(); R.assistant.updateContext(); savePosition(); },
      onScale: updateZoomLabel,
    });
    const pdf = R.pdf;
    try {
      await pdf.load(blob, { zoom: pos.zoom || 'auto', page: pos.page || 1, fraction: pos.fraction });
    } catch (err) {
      if (R?.pdf !== pdf) return;
      console.error(err);
      render(doc, html`<div class="doc-paste"><div class="empty">PDF 无法渲染：${err && err.message ? err.message : '未知错误'}。可以切换到文本视图，粘贴原文继续。</div></div>`);
      return;
    }
    if (R?.pdf !== pdf) return;
    setNightMode(store.state.settings.pdfNight ?? (store.state.settings.theme === 'dark'));
    R.assistant.updateContext();
    updateZoomLabel();
    R.pdf.setHighlights(notesFor(paper.id));
    refreshMarkers();
    R.pdf.setSide(renderSidePage);
    await loadTranslation();
    if (R?.pdf !== pdf) return;
    updateTransBar();
    if (Object.keys(R.tr.map).length) {
      // Parse all pages in the background so the saved translation can be matched and shown.
      try {
        await pdfParagraphs();
        if (R?.pdf !== pdf) return;
        if (paper.showTranslation && coverage() > 0) pdf.showSide(true);
        updateTransBar();
      } catch (error) { console.warn('译文排版失败', error); }
    }
    if (R?.pdf !== pdf) return;
    // Only expose page controls once the final layout can accept navigation.
    pager.hidden = false;
    $('#pdfTools').hidden = false;
    $('#nightBtn').hidden = false;
    $('#pageTotal').textContent = pdf.pageCount;
    pdf.restorePosition(pos.page || 1, pos.fraction);
    updatePager();
    R.restoring = false;
  } else {
    doc.className = 'doc text-mode';
    pager.hidden = true;
    await loadTextSource();
    if (!R || R.paper !== paper || R.view !== 'text') return;
    renderText();
    updateTransBar();
    const pos = R.position;
    if (pos.textScroll) doc.scrollTop = pos.textScroll;
  }
}

function updatePager() {
  const pdf = R.pdf;
  $('#pageInput').value = pdf.current;
  $('#prevPage').disabled = pdf.current <= 1;
  $('#nextPage').disabled = pdf.current >= pdf.pageCount;
}

function updateZoomLabel() {
  const el = $('#zoomLabel');
  if (el && R?.pdf) {
    el.textContent = Math.round(R.pdf.scale * 100) + '%';
    el.setAttribute('aria-pressed', String(R.pdf.zoom === 'auto'));
    $('[data-zoom="fit"]').setAttribute('aria-pressed', String(R.pdf.zoom === 'fit'));
  }
}

// The text view (papers without a PDF) shows the pasted text. Translations are keyed by paragraph
// content, so they survive re-pasting unchanged paragraphs.
async function loadTextSource() {
  R.textSource = textOf(R.paper) ? 'paste' : 'none';
  await loadTranslation();
}

async function loadTranslation() {
  if (R.tr.loaded) return;
  const paper = R.paper;
  try { const t = await dbGetTranslation(paper.id); if (t && t.map && R && R.paper === paper) { R.tr.map = t.map; R.tr.meta = t.meta || null; } } catch (err) { console.error(err); }
  if (R && R.paper === paper) R.tr.loaded = true;
}

function renderText() {
  const doc = $('#doc');
  const paper = R.paper;
  const source = R.textSource === 'paste' ? textOf(paper) : '';
  const { text, paragraphs } = paragraphize(source);
  R.text = text;
  R.paras = paragraphs.map(p => ({ ...p, key: textKey(p.text) }));
  if (!text) {
    render(doc, html`${textBar()}<div class="doc-paste"><div class="empty">这篇论文没有 PDF。把原文粘贴进来后，可以逐句划词、翻译、做笔记，也可以全文翻译对照。<br><button class="btn btn-primary" style="margin-top:10px" id="pasteNow">粘贴原文</button></div></div>`);
    $('#pasteNow').onclick = pasteModal;
    return;
  }
  const notes = notesFor(paper.id).filter(n => n.anchor && n.anchor.kind === 'text');
  const marks = notes.map(n => { const loc = resolveTextAnchor(text, n.anchor); return loc ? { id: n.id, kind: n.type, color: n.color, start: loc.start, end: loc.end } : null; }).filter(Boolean);
  const showZh = !!paper.showTranslation;
  const blocks = R.paras.map(p => {
    if (isPageMarker(p.text)) return `<div class="page-mark" data-start="${p.start}" data-end="${p.end}">${esc(p.text.slice(1, -1))}</div>`;
    const segs = segmentText(p.text, marksForParagraph(p, marks));
    const inner = segs.map(seg => seg.marks.length
      ? `<mark class="hl-${highlightColorMeta(seg.marks.at(-1).color).id} ${seg.marks.some(m => m.kind === 'question') ? 'question' : seg.marks.some(m => m.kind === 'comment') ? 'comment' : ''} ${seg.marks.length > 1 ? 'multi' : ''}" data-notes="${esc(seg.marks.map(m => m.id).join(','))}">${esc(seg.text)}</mark>`
      : esc(seg.text)).join('');
    const heading = p.text.length < 90 && !/[.。!;:,]$/.test(p.text) && !/\s{2,}/.test(p.text) && p.text.split(' ').length < 12;
    const tag = heading ? 'h3' : 'p';
    const zh = showZh ? R.tr.map[p.key] : '';
    return `<${tag} data-start="${p.start}" data-end="${p.end}" data-key="${esc(p.key)}">${inner}</${tag}>` + (zh ? `<p class="zh" data-zh="${esc(p.key)}">${esc(zh)}</p>` : '');
  }).join('');
  render(doc, html`${textBar()}<article class="article" id="article">${raw(blocks)}</article>`);
}

function textBar() {
  const paper = R.paper;
  const tr = R.tr;
  const total = R.paras.filter(p => translatable(p.text)).length;
  const done = R.paras.filter(p => translatable(p.text) && tr.map[p.key]).length;
  const src = R.textSource === 'paste' ? '粘贴的文本' : '没有文本';
  let trPart = '';
  if (paper.demo || !total) trPart = '';
  else if (tr.running) trPart = html`<span class="muted">翻译中 ${tr.running.done}/${tr.running.total} 段…</span><button class="btn btn-sm" data-tr="stop">停止</button>`;
  else if (!done) trPart = html`<button class="btn btn-sm btn-primary" data-tr="start" title="逐段翻译，用当前平台的快速模型；译文保存在本机，下次直接显示">全文翻译 · ${total} 段</button>`;
  else trPart = html`<label class="checkbox"><input type="checkbox" data-tr="toggle" ${paper.showTranslation ? 'checked' : ''}> 显示译文</label><span class="muted">已翻译 ${done}/${total} 段${tr.meta && tr.meta.model ? ' · ' + tr.meta.model : ''}</span>${done < total ? html`<button class="btn btn-sm" data-tr="start">继续翻译</button>` : html`<button class="btn btn-sm btn-ghost" data-tr="redo" title="丢弃已有译文，重新翻译全文">重新翻译</button>`}`;
  return html`<div class="doc-bar"><span class="muted">${src}</span>${paper.demo ? '' : html`<button class="btn btn-sm btn-ghost" data-src="paste">${R.textSource === 'paste' ? '编辑文本' : '粘贴原文'}</button>`}${R.pdfMissing ? html`<span class="muted">· PDF 不在这台浏览器里</span><button class="btn btn-sm btn-ghost" data-src="reimport" title="按文件哈希匹配，笔记和记录会自动关联">重新导入 PDF</button>` : ''}<span class="spacer"></span>${trPart}</div>`;
}

function refreshTextBar() {
  const old = $('.doc-bar');
  if (!old) return;
  const holder = document.createElement('div');
  render(holder, textBar());
  old.replaceWith(holder.firstElementChild);
}

function insertTranslations(results) {
  const article = $('#article');
  if (!article || !R.paper.showTranslation) return;
  for (const [key, zh] of results) {
    const el = article.querySelector(`[data-key="${CSS.escape(key)}"]`);
    if (!el) continue;
    const next = el.nextElementSibling;
    if (next && next.dataset.zh === key) { next.textContent = zh; continue; }
    const z = document.createElement('p'); z.className = 'zh'; z.dataset.zh = key; z.textContent = zh;
    el.after(z);
  }
}

async function persistTranslation() {
  try { await dbPutTranslation(R.paper.id, { map: R.tr.map, meta: R.tr.meta }); } catch (err) { console.error(err); }
}

async function translateAll() {
  const paper = R.paper;
  if (paper.demo) { toast('示例论文不调用模型；导入自己的 PDF 后可用'); return; }
  if (paper.noAI) { toast('这篇论文已设为不发送给 AI', { type: 'error' }); return; }
  if (!aiReady(store.state.settings)) { toast('AI 未配置，请先到设置页填入 API Key', { type: 'error' }); return; }
  startTranslation();
}

// Paragraphs of one PDF page, reflowed from the text lines (cached per page).
function pageParas(n, lines = null) {
  if (R.pageParas[n]) return R.pageParas[n];
  const src = lines || (R.pdf ? R.pdf.pageLines(n) : []);
  if (!src.length) return [];
  const paras = reflowLines(src, { pageWidth: R.pdf.pages[n - 1].width }).map(p => ({ ...p, key: textKey(p.text), page: n }));
  R.pageParas[n] = paras;
  return paras;
}

async function pdfParagraphs() {
  const all = [];
  const pdf = R.pdf;
  for (let n = 1; n <= pdf.pageCount; n++) {
    const lines = await pdf.ensurePageLines(n);
    if (R?.pdf !== pdf) return all;
    all.push(...pageParas(n, lines));
  }
  return all;
}

async function startTranslation() {
  const paper = R.paper;
  if (R.tr.running) return;
  await loadTranslation();
  let paras;
  if (R.view === 'pdf') { if (!R.pdf) return; paras = await pdfParagraphs(); if (!R || R.paper !== paper) return; }
  else paras = R.paras;
  const seen = new Set();
  const todo = paras.filter(p => translatable(p.text) && !R.tr.map[p.key] && !seen.has(p.key) && seen.add(p.key)).map(p => ({ key: p.key, text: p.text, page: p.page || null }));
  paper.showTranslation = true; store.save();
  if (R.view === 'pdf') R.pdf.showSide(true); else renderText();
  if (!todo.length) { updateTransBar(); toast('全文已经翻译过，直接显示'); return; }
  const pageOf = new Map(todo.map(p => [p.key, p.page]));
  const ctrl = translateParagraphs({
    settings: store.state.settings, paragraphs: todo,
    onResult: results => {
      if (!R || R.paper !== paper) return;
      const pages = new Set();
      for (const [k, zh] of results) { R.tr.map[k] = zh; if (pageOf.get(k)) pages.add(pageOf.get(k)); }
      R.tr.running.done += results.length;
      if (R.view === 'pdf') { if (R.pdf) R.pdf.refreshSide([...pages]); } else { insertTranslations(results); refreshTextBar(); }
      updateTransBar(); persistTranslation();
    },
  });
  R.tr.running = { done: 0, total: todo.length, abort: ctrl.abort };
  if (R.view === 'pdf') R.pdf.refreshSide(); else renderText();
  updateTransBar();
  const res = await ctrl.promise;
  if (!R || R.paper !== paper) return;
  R.tr.running = null;
  if (res.model) R.tr.meta = { model: res.model, provider: res.provider, at: new Date().toISOString() };
  await persistTranslation();
  if (res.ok) toast(`全文翻译完成：${res.done} 段`, { type: 'ok' });
  else if (res.aborted) toast(`已停止，保留了 ${res.done} 段译文`);
  else toast('翻译中断：' + res.error, { type: 'error', sticky: true });
  if (R.view === 'text') renderText(); else if (R.pdf) R.pdf.refreshSide();
  updateTransBar();
}

// Keep vertical alignment on short single-column pages. Dense translations and multi-column
// pages flow normally, so the row grows with the translation without clipping its last lines.
function renderSidePage(num, el, page) {
  if (!R?.pdf) return;
  if (el._hover) clearSourceMarks(el);
  const paras = pageParas(num);
  const multi = paras.some(p => p.column !== 'single');
  const running = R.tr.running;
  const blocks = [];
  el.replaceChildren();
  el.classList.toggle('flow', multi);
  let lastColumn = '';
  for (const p of paras) {
    if (!translatable(p.text)) continue;
    const zh = R.tr.map[p.key];
    if (!zh && !running) continue;
    if (multi && p.column !== lastColumn) {
      const label = document.createElement('div');
      label.className = 'zh-column';
      label.textContent = { full: '通栏', left: '左栏', right: '右栏' }[p.column];
      el.append(label);
      lastColumn = p.column;
    }
    const d = document.createElement('div');
    d.className = 'zh-para' + (p.heading ? ' heading' : '') + (zh ? '' : ' pending');
    d.textContent = zh || '…';
    d.tabIndex = 0;
    d.setAttribute('role', 'button');
    d.title = '定位到原文';
    d._rects = p.lines.map(l => ({ x: l.x / page.width, y: l.y / page.height, w: l.w / page.width, h: l.h / page.height }));
    el.append(d);
    blocks.push(d);
  }
  if (!multi && blocks.length) {
    const height = page.el.offsetHeight;
    let bottom = 0;
    const positions = blocks.map(d => {
      const top = Math.max(d._rects[0].y * height, bottom);
      bottom = top + d.offsetHeight + 4;
      return top;
    });
    if (bottom > height) el.classList.add('flow');
    else blocks.forEach((d, i) => d.style.top = positions[i] + 'px');
  }
  if (!blocks.length) el.innerHTML = `<div class="zh-status">${running ? '翻译中…' : paras.some(p => translatable(p.text)) ? '这一页还没有译文' : '这一页没有可翻译的文字'}</div>`;
  if (el._wired) return;
  el._wired = true;
  el.addEventListener('mouseover', e => {
    const d = e.target.closest('.zh-para');
    if (d === el._hover) return;
    clearSourceMarks(el);
    el._hover = d;
    for (const r of d?._rects || []) {
      const b = document.createElement('div');
      b.className = 'zh-src';
      b.style.left = r.x * 100 + '%';
      b.style.top = r.y * 100 + '%';
      b.style.width = r.w * 100 + '%';
      b.style.height = r.h * 100 + '%';
      page.el.append(b);
    }
  });
  el.addEventListener('mouseleave', () => clearSourceMarks(el));
  el.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.target.click(); }
  });
  el.addEventListener('click', e => {
    const d = e.target.closest('.zh-para');
    if (!d || !window.getSelection()?.isCollapsed) return;
    navigatePdf(num, { rect: d._rects[0] });
  });
}

function clearSourceMarks(el) {
  el._hover = null;
  el.previousElementSibling.querySelectorAll('.zh-src').forEach(b => b.remove());
}

// Paragraphs of the current document that already have a translation.
function coverage() {
  const paras = R.view === 'pdf' ? Object.values(R.pageParas).flat() : R.paras;
  let n = 0;
  for (const p of paras) if (R.tr.map[p.key]) n++;
  return n;
}

function updateTransBar() {
  const b = $('#transBtn'); if (!b || !R) return;
  const paper = R.paper;
  const has = coverage() > 0;
  const run = R.tr.running;
  const shown = !!paper.showTranslation && (has || !!run);
  b.textContent = run ? `翻译中 ${run.done}/${run.total}` : has ? '对照译文' : '全文翻译';
  b.classList.toggle('active', shown);
  b.setAttribute('aria-pressed', String(shown));
  $('#transStop').hidden = !run;
  $('#transMenu').hidden = !has || !!run;
}

async function onTransBtn() {
  const paper = R.paper;
  const has = coverage() > 0;
  if (!has && !R.tr.running) return translateAll();
  paper.showTranslation = !paper.showTranslation; store.save();
  if (R.view === 'pdf' && R.pdf) R.pdf.showSide(paper.showTranslation); else renderText();
  updateTransBar();
}

async function clearTranslation(paper) {
  try {
    const etag = await store.commit(s => { s.papers.find(x => x.id === paper.id).showTranslation = false; });
    await dbDeleteTranslation(paper.id, etag);
    if (R?.paper !== paper) return false;
    R.tr.map = {}; R.tr.meta = null;
    return true;
  } catch (err) {
    toast('译文删除未确认，请重新加载后核对。' + err.message, {type:'error'});
    return false;
  }
}

async function onTransMenu() {
  const paper = R.paper;
  const choice = await choiceDialog({ title: '译文', message: R.tr.meta ? `已有译文：${R.tr.meta.model || ''} · ${fmtDateTime(R.tr.meta.at)}。鼠标放在译文段落上会标出对应的原文。` : '', choices: [
    { id: 'continue', label: '继续翻译', desc: '只翻译还没有译文的段落' },
    { id: 'redo', label: '重新翻译', desc: '丢弃已有译文，重新调用模型' },
    { id: 'clear', label: '删除译文', desc: '从本机删除这篇论文的译文' },
  ] });
  if (!choice) return;
  if (choice === 'continue') return translateAll();
  if (choice === 'redo' && !await confirmDialog({ title: '重新翻译全文？', message: '已有的译文会被丢弃，重新调用模型翻译。', confirmText: '重新翻译', danger: true })) return;
  if (!await clearTranslation(paper)) return;
  if (choice === 'redo') return translateAll();
  if (R.view === 'pdf' && R.pdf) R.pdf.showSide(false); else renderText();
  updateTransBar();
  toast('已删除译文');
}

async function onTextBarClick(b) {
  const paper = R.paper;
  if (b.dataset.src === 'paste') return pasteModal();
  if (b.dataset.src === 'reimport') return $('#fileInput').click();
  const act = b.dataset.tr;
  if (act === 'toggle') { paper.showTranslation = b.checked; store.save(); renderText(); updateTransBar(); }
  else if (act === 'start') translateAll();
  else if (act === 'stop') { if (R.tr.running) R.tr.running.abort(); }
  else if (act === 'redo') {
    if (!await confirmDialog({ title: '重新翻译全文？', message: '已有的译文会被丢弃，重新调用模型翻译。', confirmText: '重新翻译', danger: true })) return;
    if (!await clearTranslation(paper)) return;
    translateAll();
  }
}

function refreshMarks() {
  if (!R) return;
  if (R.view === 'pdf' && R.pdf) R.pdf.setHighlights(notesFor(R.paper.id));
  else if (R.view === 'text') { const top = $('#doc').scrollTop; renderText(); $('#doc').scrollTop = top; }
  refreshMarkers();
  if (R.assistant) R.assistant.refresh();
}

const AI_ACTIONS = ['translate', 'explain', 'summarize', 'ask'];

// Note markers on PDF pages: one small tag right after the text a comment or question belongs to.
// Highlights are visible on their own and translations are not notes, so neither gets a marker.
function refreshMarkers() {
  if (!R || !R.pdf || R.view !== 'pdf') return;
  const items = [];
  for (const n of notesFor(R.paper.id)) {
    if (!n.text || !n.anchor || n.anchor.kind !== 'pdf' || !(n.anchor.rects || []).length) continue;
    const rects = n.anchor.rects;
    const last = rects[rects.length - 1];
    items.push({ id: n.id, kind: 'note', page: n.anchor.page, x: last.x + last.w, y: last.y, title: (n.type === 'question' ? '疑问' : '笔记') + '：' + n.text.slice(0, 60) });
  }
  R.pdf.setMarkers(items);
}

function colorChoices(color, compact = false) {
  return HIGHLIGHT_COLORS.map(c => html`<button data-color="${c.id}" class="color-choice" title="${c.label}" aria-label="${c.label}" aria-pressed="${String(c.id === color)}"><i class="hl-swatch ${c.id}"></i>${compact ? '' : c.short}</button>`);
}

function wireColorChoices(pop, n) {
  $$('[data-color]', pop).forEach(b => b.onclick = () => {
    n.color = b.dataset.color;
    $$('[data-color]', pop).forEach(choice => choice.setAttribute('aria-pressed', String(choice === b)));
    store.save();
    refreshMarks();
  });
}

// Card shown when a highlight, mark or margin marker is clicked: the note itself, in place.
function noteCard(n, rect) {
  const pop = $('#popover');
  const label = { highlight: '高亮', comment: '笔记', question: '疑问' };
  render(pop, html`<div class="pop-head"><span class="badge ${n.type === 'question' ? 'badge-warn' : 'badge-accent'}">${label[n.type]}${n.type === 'question' && n.resolved ? ' · 已解决' : ''}</span><span class="muted">${fmtDateTime(n.at)}</span><button class="icon-btn" data-close aria-label="关闭">×</button></div>
    ${n.quote ? html`<div class="quote" style="margin:4px 0 8px">${dehyphenate(n.quote).slice(0, 300)}</div>` : ''}
    <div class="pop-body">${n.text ? n.text : html`<span class="muted">这条高亮还没有说明，点「编辑」可以补一句。</span>`}</div>
    <div class="color-picker">${colorChoices(n.color)}</div>
    <div class="pop-actions"><button class="btn btn-sm" data-edit>编辑</button>${n.type === 'question' && !n.resolved ? html`<button class="btn btn-sm" data-resolve>标为已解决</button>` : ''}<button class="btn btn-sm btn-ghost" data-side>在侧栏查看</button><span style="flex:1"></span><button class="btn btn-sm btn-ghost" data-delete>删除</button></div>`);
  placePopover(rect);
  wireColorChoices(pop, n);
  pop.querySelector('[data-close]').onclick = hidePopover;
  pop.querySelector('[data-edit]').onclick = () => noteEditor(n, rect);
  pop.querySelector('[data-side]').onclick = () => { hidePopover(); R.assistant.showNote(n.id); };
  pop.querySelector('[data-delete]').onclick = () => { store.state.notes = store.state.notes.filter(x => x.id !== n.id); store.save(); hidePopover(); refreshMarks(); toast('已删除'); };
  const res = pop.querySelector('[data-resolve]'); if (res) res.onclick = () => { n.resolved = true; store.save(); hidePopover(); refreshMarks(); };
}

// A margin marker may hold several notes and answers; list them, or open directly when there is one.
function markerPopover(ids, rect) {
  const notes = ids.map(id => store.state.notes.find(x => x.id === id)).filter(Boolean);
  const events = ids.map(id => store.state.events.find(x => x.id === id)).filter(Boolean);
  if (notes.length === 1 && !events.length) return noteCard(notes[0], rect);
  if (events.length === 1 && !notes.length) { R.assistant.showEvent(events[0].id); return; }
  const pop = $('#popover');
  const names = { translate: '翻译', explain: '解释', summarize: '总结', ask: '提问' };
  render(pop, html`<div class="pop-head"><span class="badge badge-accent">这一处的记录</span><span class="muted">${notes.length + events.length} 条</span><button class="icon-btn" data-close aria-label="关闭">×</button></div>
    <div class="pop-body stack">
      ${notes.map(n => html`<button class="choice" data-note-id="${n.id}"><b>${n.type === 'highlight' ? '高亮' : n.type === 'question' ? '疑问' : '笔记'}</b><small>${(n.text || n.quote || '').slice(0, 90)}</small></button>`)}
      ${events.map(e => html`<button class="choice" data-event-id="${e.id}"><b>✦ ${names[e.action] || e.action}</b><small>${(e.question || e.quote || '').slice(0, 90)}</small></button>`)}
    </div>`);
  placePopover(rect);
  pop.querySelector('[data-close]').onclick = hidePopover;
  pop.querySelectorAll('[data-note-id]').forEach(b => b.onclick = () => { const n = store.state.notes.find(x => x.id === b.dataset.noteId); if (n) noteCard(n, rect); });
  pop.querySelectorAll('[data-event-id]').forEach(b => b.onclick = () => { hidePopover(); R.assistant.showEvent(b.dataset.eventId); });
}

// ---------- selection ----------
function readSelection() {
  if (!R) return null;
  if (R.view === 'pdf' && R.pdf) {
    const info = R.pdf.selectionInfo();
    if (!info) return null;
    const anchor = makePdfAnchor(info);
    const loc = locateQuote(info.pageText, info.quote);
    const context = loc ? info.pageText.slice(Math.max(0, loc.start - 500), loc.end + 500) : info.quote;
    return { quote: info.quote, quoteClean: dehyphenate(info.quote), anchor, context: dehyphenate(context.replace(/\s+/g, ' ').trim()), bounding: info.bounding };
  }
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const article = $('#article');
  if (!article || !article.contains(range.startContainer) || !article.contains(range.endContainer)) return null;
  const blockOf = node => (node.nodeType === 1 ? node : node.parentElement).closest('[data-start]');
  const sb = blockOf(range.startContainer), eb = blockOf(range.endContainer);
  if (!sb || !eb) return null;
  const offsetIn = (block, node, offset) => { const r = document.createRange(); r.setStart(block, 0); r.setEnd(node, offset); return r.toString().length; };
  const start = Number(sb.dataset.start) + offsetIn(sb, range.startContainer, range.startOffset);
  const end = Number(eb.dataset.start) + offsetIn(eb, range.endContainer, range.endOffset);
  if (end <= start) return null;
  const quote = R.text.slice(start, end).replace(/\s+/g, ' ').trim();
  if (!quote) return null;
  return { quote, quoteClean: quote, anchor: makeTextAnchor(R.text, start, end), context: R.text.slice(Math.max(0, start - 400), end + 400).replace(/\s+/g, ' ').trim(), bounding: range.getBoundingClientRect() };
}



function showToolbar(rect) {
  const tb = $('#selToolbar');
  R.assistant.updateContext();
  tb.hidden = false;
  const w = tb.offsetWidth || 360;
  tb.style.left = Math.max(8, Math.min(rect.left + rect.width / 2 - w / 2, window.innerWidth - w - 8)) + 'px';
  const y = rect.top < tb.offsetHeight + 16 ? rect.bottom + 8 : rect.top - tb.offsetHeight - 8;
  tb.style.top = Math.max(8, Math.min(y, innerHeight - tb.offsetHeight - 8)) + 'px';
}
function hideToolbar() { const tb = $('#selToolbar'); if (tb) tb.hidden = true; }

function clearSelection() {
  R.sel = null;
  window.getSelection()?.removeAllRanges();
  hideToolbar();
  R.assistant.updateContext();
}

// Selection handles (touch), shift+arrow extension and double-click all change the selection without a
// mouseup; keep the stored selection and the toolbar in step with what is actually selected.
const onSelectionChange = debounce(() => {
  if (!R) return;
  if ($('#modal').open) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return;
  const info = readSelection();
  if (info) { R.sel = info; showToolbar(info.bounding); }
}, 120);

function onMouseUp(e) {
  if (!e.target || e.target.nodeType !== 1) return;
  if (!R) return;
  if (e.target.closest('#selToolbar, #popover, dialog, .assistant, .reader-bar, .pdf-panel')) return;
  setTimeout(() => {
    if (!R) return;
    const sel = readSelection();
    if (sel) { R.sel = sel; showToolbar(sel.bounding); touchSession(store.state, R.paper.id); }
    else { R.sel = null; hideToolbar(); R.assistant.updateContext(); }
  }, 0);
}

// ---------- actions ----------
async function act(action, color = 'yellow') {
  // Always prefer the live selection: handles dragged on touch screens or keyboard-extended selections
  // change the selection without another mouseup.
  const live = readSelection();
  if (live) R.sel = live;
  const sel = R.sel;
  if (!sel && action !== 'ask') { toast('先在原文中选中一段文字'); return; }
  const paper = R.paper;
  hideToolbar();
  if (action === 'translate') return translatePopover(sel);
  if (action === 'explain' || action === 'summarize') { ensureAssistant(); R.assistant.runAction(action, sel); return; }
  if (action === 'ask') { ensureAssistant(); R.assistant.focusAsk(sel); return; }
  if (action === 'highlight') {
    const note = addNote('highlight', sel, '', color);
    clearSelection();
    if (note) note.durable.then(() => toast('已高亮 · ' + highlightColorMeta(color).label, { type: 'ok' })).catch(() => {});
    return;
  }
  if (action === 'note') return notePopover(sel);
  if (action === 'english') {
    const term = (sel.quoteClean || sel.quote).replace(/\s+/g, ' ').trim().slice(0, 240);
    const sentence = sentenceAround(sel.context, term);
    editKnowledgeModal(null, () => R && R.assistant.refresh(), { kind: isSingleWordTerm(term) ? 'word' : 'phrase', paperId: paper.id, term, sourceQuote: sentence && sentence !== term ? sentence : '', contexts: sentence && sentence !== term ? [{ paperId: paper.id, sentence, page: sel.anchor && sel.anchor.page || null, at: new Date().toISOString() }] : [] });
  }
}

function ensureAssistant() {
  toggleAssistant(true);
}

function addNote(type, sel, text, color = 'yellow') {
  const n = newNote({ paperId: R.paper.id, type, color, anchor: sel.anchor, quote: sel.quoteClean || sel.quote, text });
  store.state.notes.push(n);
  store.state.events.push(newEvent({ paperId: R.paper.id, action: type === 'highlight' ? 'highlight' : 'note', scope: 'selection', quote: sel.quote, anchor: sel.anchor, response: text, status: 'done' }));
  touchSession(store.state, R.paper.id);
  const r = store.save();
  refreshMarks();
  return r.ok ? r : null;
}

// ---------- popovers ----------
function placePopover(rect) {
  const pop = $('#popover');
  pop.hidden = false;
  const w = pop.offsetWidth || 440, h = pop.offsetHeight || 200;
  let top = rect.bottom + 10;
  if (top + h > window.innerHeight - 10) top = Math.max(10, rect.top - h - 10);
  pop.style.top = top + 'px';
  pop.style.left = Math.max(10, Math.min(rect.left, window.innerWidth - w - 10)) + 'px';
}
function hidePopover() { const pop = $('#popover'); if (pop) { pop.hidden = true; pop.innerHTML = ''; } }

async function translatePopover(sel) {
  const pop = $('#popover');
  // Single words: offline dictionary first (instant), AI only on request or when the word is unknown.
  if (isSingleWord(sel.quoteClean || sel.quote)) {
    render(pop, html`<div class="pop-head"><span class="badge badge-accent">词典</span><span>查询中…</span><button class="icon-btn" data-close aria-label="关闭">×</button></div>`);
    placePopover(sel.bounding);
    pop.querySelector('[data-close]').onclick = hidePopover;
    let entry = null;
    try { entry = await lookupWord(sel.quoteClean || sel.quote); } catch (err) { console.warn(err); }
    if (!R || pop.hidden) return;
    if (entry) {
      const inBook = !!findVocab(store.state, entry.word) || !!findVocab(store.state, entry.input);
      const sentence = sentenceAround(sel.context, sel.quoteClean || sel.quote);
      const ev = mkEvent({ paperId: R.paper.id, action: 'translate', scope: 'selection', quote: sel.quoteClean || sel.quote, anchor: sel.anchor, response: entry.translation, provider: 'dictionary', model: '词典', status: 'done', latencyMs: 0 });
      store.state.events.push(ev); touchSession(store.state, R.paper.id);
      let autoAdded = false;
      if (store.state.settings.autoVocab && !inBook) { addToVocab(store.state, { term: entry.word, meaning: entry.translation.split('\n')[0], phonetic: entry.phonetic, paperId: R.paper.id, sentence, page: sel.anchor && sel.anchor.page, sourceEventId: ev.id, schedule: false }); autoAdded = true; }
      store.save(); R.assistant.refresh();
      const renderDict = added => render(pop, html`<div class="pop-head"><span class="badge badge-accent">词典</span><span><b>${entry.word}</b>${entry.phonetic ? html` <span class="muted">/${entry.phonetic}/</span>` : ''}${entry.tags.length ? html` · <span class="muted">${entry.tags.join(' ')}</span>` : ''}</span><button class="icon-btn" data-close aria-label="关闭">×</button></div>
        <div class="pop-body dict-body">${entry.translation.split('\n').map(l => html`<div>${l}</div>`)}</div>
        <div class="pop-actions"><button class="btn btn-sm ${added ? '' : 'btn-primary'}" data-vocab ${added ? 'disabled' : ''}>${added ? (autoAdded ? '已自动加入生词本' : '已在生词本') : '加入生词本'}</button><button class="btn btn-sm" data-ai>AI 看语境</button><span style="flex:1"></span><span class="hint">离线词典</span></div>`);
      renderDict(inBook || autoAdded);
      placePopover(sel.bounding);
      const wire = () => {
        pop.querySelector('[data-close]').onclick = hidePopover;
        pop.querySelector('[data-ai]').onclick = () => aiTranslatePopover(sel);
        const vb = pop.querySelector('[data-vocab]');
        if (vb) vb.onclick = () => {
          const r = addToVocab(store.state, { term: entry.word, meaning: entry.translation.split('\n')[0], phonetic: entry.phonetic, paperId: R.paper.id, sentence, page: sel.anchor && sel.anchor.page, sourceEventId: ev.id });
          store.save(); R.assistant.refresh();
          toast(r.created ? `「${entry.word}」已加入生词本，明天开始复习` : `「${entry.word}」已在生词本，补充了这条出处`, { type: 'ok' });
          renderDict(true); wire();
        };
      };
      wire();
      return;
    }
  }
  return aiTranslatePopover(sel);
}

function aiTranslatePopover(sel) {
  const pop = $('#popover');
  const short = isShortPhrase(sel.quoteClean || sel.quote);
  render(pop, html`<div class="pop-head"><span class="badge badge-accent">翻译</span><span id="popMeta">准备中…</span><button class="icon-btn" data-close aria-label="关闭">×</button></div><div class="pop-body md streaming-dot" id="popBody"></div><div class="pop-actions"><button class="btn btn-sm" data-english>${short ? '加入生词本' : '存为表达'}</button><button class="btn btn-sm btn-ghost" data-explain>继续解释</button></div>`);
  placePopover(sel.bounding);
  ensureAssistant();
  let current = null;
  R.assistant.runAction('translate', sel, {
    onUpdate: ev => {
      current = ev;
      const body = $('#popBody'); const meta = $('#popMeta');
      if (!body) return;
      if (ev.status === 'unavailable') { render(body, html`<span class="muted">${ev.error}</span>`); body.classList.remove('streaming-dot'); meta.textContent = '未调用 AI'; }
      else if (ev.status === 'error') { render(body, html`<span class="muted">${ev.error}</span>`); body.classList.remove('streaming-dot'); meta.textContent = '失败'; }
      else { if (ev.response) { render(body, markdownLite(ev.response)); renderMath(body); } else if (ev.thinking) render(body, html`<span class="muted">模型思考中…</span>`); if (ev.status !== 'streaming') { body.classList.remove('streaming-dot'); meta.textContent = (ev.status === 'demo' ? '示例译文' : ev.model) + (ev.latencyMs ? ' · ' + (ev.latencyMs / 1000).toFixed(1) + 's' : ''); } else meta.textContent = ev.thinking && !ev.response ? '思考中…' : '生成中…'; }
    },
  });
  pop.querySelector('[data-close]').onclick = hidePopover;
  pop.querySelector('[data-english]').onclick = () => {
    const term = (sel.quoteClean || sel.quote).slice(0, 240);
    const meaning = current && ['done', 'demo'].includes(current.status) ? current.response.replace(/\*\*/g, '').split('\n')[0].replace(/^本句中的意思[：:]\s*/, '').slice(0, 200) : '';
    if (short) {
      const r = addToVocab(store.state, { term, meaning, paperId: R.paper.id, sentence: sentenceAround(sel.context, term), page: sel.anchor && sel.anchor.page, sourceEventId: current ? current.id : null });
      store.save(); R.assistant.refresh();
      toast(r.created ? `「${term}」已加入生词本，明天开始复习` : `「${term}」已在生词本，补充了这条出处`, { type: 'ok' });
      return;
    }
    hidePopover(); editKnowledgeModal(null, () => R && R.assistant.refresh(), { kind: 'phrase', paperId: R.paper.id, term, meaning, sourceQuote: sentenceAround(sel.context, term) || '', sourceEventId: current ? current.id : null });
  };
  pop.querySelector('[data-explain]').onclick = () => { hidePopover(); R.assistant.runAction('explain', sel); };
}

function notePopover(sel) {
  const pop = $('#popover');
  render(pop, html`<div class="pop-head"><span class="badge badge-accent">笔记</span><span class="truncate">${sel.quote.slice(0, 80)}</span><button class="icon-btn" data-close aria-label="关闭">×</button></div>
    <textarea id="noteText" placeholder="我的理解、疑问，或和我的研究的关系…"></textarea>
    <div class="pop-actions"><label class="checkbox"><input type="radio" name="ntype" value="comment" checked> 笔记</label><label class="checkbox"><input type="radio" name="ntype" value="question"> 疑问</label><span style="flex:1"></span><button class="btn btn-sm btn-primary" data-save>保存</button></div>`);
  placePopover(sel.bounding);
  const ta = $('#noteText'); ta.focus();
  const save = () => {
    const text = ta.value.trim();
    if (!text) { ta.focus(); toast('请先输入内容'); return; }
    const type = pop.querySelector('input[name=ntype]:checked').value;
    const saved = addNote(type, sel, text);
    if (!saved) return;
    clearSelection();
    hidePopover();
    saved.durable.then(() => toast('笔记已存本机', { type: 'ok' })).catch(() => {});
  };
  pop.querySelector('[data-save]').onclick = save;
  ta.onkeydown = e => { if (!e.isComposing && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save(); };
  pop.querySelector('[data-close]').onclick = hidePopover;
}

function noteEditor(n, rect) {
  const pop = $('#popover');
  const label = { highlight: '高亮', comment: '笔记', question: '疑问' };
  render(pop, html`<div class="pop-head"><span class="badge badge-accent">${label[n.type]}</span><span class="truncate">${n.quote.slice(0, 80)}</span><button class="icon-btn" data-close aria-label="关闭">×</button></div>
    <div class="color-picker">${colorChoices(n.color)}</div>
    <textarea id="noteText" placeholder="${n.type === 'highlight' ? '给这条高亮加一句说明（可选）' : ''}">${n.text}</textarea>
    <div class="pop-actions"><button class="btn btn-sm btn-primary" data-save>保存</button>${n.type === 'question' && !n.resolved ? html`<button class="btn btn-sm" data-resolve>标为已解决</button>` : ''}<span style="flex:1"></span><button class="btn btn-sm btn-ghost" data-delete>删除</button></div>`);
  wireColorChoices(pop, n);
  placePopover(rect || { left: window.innerWidth / 2 - 220, top: 120, bottom: 120, width: 0 });
  const ta = $('#noteText'); ta.focus();
  pop.querySelector('[data-save]').onclick = () => {
    const text = ta.value.trim();
    if (!text && n.type !== 'highlight') { ta.focus(); toast('请先输入内容'); return; }
    n.text = text;
    if (n.type === 'highlight' && text) n.type = 'comment';
    const saved = store.save();
    if (!saved.ok) return;
    hidePopover();
    refreshMarks();
    saved.durable.then(() => toast('笔记修改已存本机', { type: 'ok' })).catch(() => {});
  };
  ta.onkeydown = e => { if (!e.isComposing && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) pop.querySelector('[data-save]').click(); };
  pop.querySelector('[data-delete]').onclick = () => { store.state.notes = store.state.notes.filter(x => x.id !== n.id); store.save(); hidePopover(); refreshMarks(); toast('已删除'); };
  const res = pop.querySelector('[data-resolve]'); if (res) res.onclick = () => { n.resolved = true; store.save(); hidePopover(); refreshMarks(); };
  pop.querySelector('[data-close]').onclick = hidePopover;
}

function pasteModal() {
  const p = R.paper;
  const dlg = modal({ title: '粘贴原文片段', wide: true, body: html`<p class="small muted">从 PDF 复制一段原文贴在这里。文本视图适合逐句翻译和精读；已有的高亮会按原文内容重新定位。</p><textarea id="pasteText" style="min-height:260px;font-family:var(--font-article)">${p.excerptText}</textarea><div class="modal-actions"><button class="btn" data-cancel>取消</button><button class="btn btn-primary" data-ok>使用这段文本</button></div>` });
  dlg.querySelector('[data-cancel]').onclick = closeModal;
  dlg.querySelector('[data-ok]').onclick = () => {
    if (p.demo) { toast('示例文本固定，请导入自己的 PDF 后再粘贴', { type: 'error' }); return; }
    p.excerptText = $('#pasteText').value.replace(/\r\n?/g, '\n').trim();
    p.readerView = 'text'; R.view = 'text';
    store.save(); closeModal(); showDoc();
  };
  $('#pasteText').focus();
}

// ---------- navigation inside the document ----------
function setNightMode(on) {
  document.body.dataset.theme = on ? 'dark' : store.state.settings.theme || 'light';
  $('#doc').classList.toggle('pdf-dark-page', on);
  render($('#nightBtn'), icon(on ? 'sun' : 'moon'));
  $('#nightBtn').title = on ? '切换为白纸' : 'PDF 夜间反色';
  $('#nightBtn').setAttribute('aria-pressed', String(on));
}

function updateBackButton() {
  const back = $('#backBtn'), prev = R.history.at(-1);
  back.hidden = !prev;
  back.title = prev ? `回到第 ${prev.page} 页` : '';
  back.setAttribute('aria-label', back.title);
  render(back, prev ? html`↩ <span>第 ${prev.page} 页</span>` : '');
}

function navigatePdf(page, { rect = null, yRatio = 0 } = {}) {
  const pdf = R.pdf, doc = $('#doc');
  if (!pdf?.pages[page - 1]) { toast('找不到对应页面'); return; }
  if (R.sel) clearSelection();
  if (pdf.current !== page) {
    R.history.push({ page: pdf.current, scrollTop: doc.scrollTop, scrollLeft: doc.scrollLeft });
    updateBackButton();
  }
  if (rect) {
    pdf.showAnchor({ kind: 'pdf', page, rects: [rect] });
    flashRegion(page, rect);
  } else pdf.goTo(page, yRatio);
}

function navigateBack() {
  const prev = R.history.pop();
  if (!prev) return;
  updateBackButton();
  $('#doc').scrollTo(prev.scrollLeft, prev.scrollTop);
}

function setPanel(name = '') {
  for (const key of ['outline', 'search']) {
    $('#' + key + 'Panel').hidden = name !== key;
    $('#' + key + 'Btn').setAttribute('aria-expanded', String(name === key));
  }
  if (name !== 'search') {
    clearTimeout(R.searchTimer);
    R.search = null;
    R.pdf?.setSearchHits([]);
  }
  if (name && R.drawerOpen) toggleAssistant(false);
  if (name === 'outline') openOutline();
  if (name === 'search') {
    const input = $('#searchInput');
    input.focus();
    input.select();
    if (!R.search) queueSearch();
  }
}

// Outline fallback, references and search share the same ordered lines, independent of canvas lifetime.
function documentPages() {
  const reader = R;
  if (!reader.pageIndex) reader.pageIndex = (async () => {
    const pdf = reader.pdf, pages = [];
    for (const p of pdf.pages) {
      if (pdf.destroyed) break;
      try {
        const lines = await pdf.ensurePageLines(p.num);
        pages.push({ page: p.num, width: p.width, height: p.height, lines });
      } catch (err) {
        if (!pdf.destroyed) console.warn('无法提取文字', p.num, err);
      }
    }
    if (R === reader && pages.length !== pdf.pageCount) toast('部分页面未能提取文字，结果可能不完整');
    return pages;
  })();
  return reader.pageIndex;
}

async function openOutline() {
  const reader = R, items = $('#outlineItems');
  if (!reader.outline) {
    items.textContent = '正在读取目录…';
    let outline = await reader.pdf.getOutlineItems();
    if (R !== reader) return;
    if (!outline.length) {
      const pages = await documentPages();
      if (R !== reader) return;
      outline = extractSmartOutline(pages.map(p => ({ ...p, paras: pageParas(p.page, p.lines) })));
    }
    reader.outline = outline;
  }
  $('#outlineTitle').textContent = reader.outline[0]?.auto ? '智能目录' : '目录';
  if (!reader.outline.length) { items.textContent = '没有书签，也未识别到章节标题。'; return; }
  render(items, reader.outline.map((entry, i) => html`<button data-entry="${i}" style="padding-left:${8 + entry.level * 14}px" class="${reader.pdf.current === entry.page ? 'current' : ''}"><span>${entry.title}</span><small>${entry.page}</small></button>`));
  items.onclick = e => {
    const b = e.target.closest('[data-entry]');
    if (!b) return;
    const entry = reader.outline[b.dataset.entry];
    setPanel();
    navigatePdf(entry.page, entry);
  };
}

function queueSearch() {
  clearTimeout(R.searchTimer);
  const query = $('#searchInput').value.trim();
  R.search = { query, hits: null, index: -1 };
  R.pdf.setSearchHits([]);
  $('#searchCount').textContent = query ? '搜索中…' : '';
  if (query) R.searchTimer = setTimeout(() => moveSearch(1), 220);
}

async function moveSearch(step) {
  clearTimeout(R.searchTimer);
  const search = R.search;
  if (!search?.query) return;
  if (!search.hits) {
    if (search.pending) return;
    search.pending = true;
    const pages = await documentPages();
    if (R?.search !== search) return;
    search.hits = pages.flatMap(page => searchPage(page, search.query));
  }
  const n = search.hits.length;
  if (!n) { $('#searchCount').textContent = '0 / 0'; return; }
  search.index = search.index < 0 ? (step > 0 ? 0 : n - 1) : (search.index + step + n) % n;
  const hit = search.hits[search.index];
  $('#searchCount').textContent = `${search.index + 1} / ${n} · 第 ${hit.page} 页`;
  R.pdf.setSearchHits(search.hits, search.index);
  navigatePdf(hit.page, hit);
}

// PDF.js may split brackets, labels and digits across separate spans.
function referenceAtClick(e) {
  const layer = e.target.closest('.textLayer');
  if (!layer || !e.target.closest('span') || !window.getSelection()?.isCollapsed) return null;
  const pos = document.caretPositionFromPoint?.(e.clientX, e.clientY);
  const caret = pos || document.caretRangeFromPoint?.(e.clientX, e.clientY);
  const node = pos ? pos.offsetNode : caret?.startContainer;
  if (!node || !layer.contains(node)) return null;
  const before = document.createRange();
  before.selectNodeContents(layer);
  before.setEnd(node, pos ? pos.offset : caret.startOffset);
  const after = before.cloneRange();
  after.collapse(false);
  after.setEnd(layer, layer.childNodes.length);
  const read = range => {
    const part = range.cloneContents();
    part.querySelectorAll('br').forEach(br => br.replaceWith(' '));
    return part.textContent;
  };
  const left = read(before).slice(-80);
  return detectReferenceAt(left + read(after).slice(0, 80), left.length);
}

async function previewReference(ref, rect) {
  const pop = $('#popover');
  render(pop, html`<div class="pop-head">正在查找 ${ref.raw}…<button class="icon-btn" data-close aria-label="关闭">×</button></div>`);
  placePopover(rect);
  const close = $('[data-close]', pop);
  close.onclick = hidePopover;
  const pages = await documentPages();
  if (!close.isConnected) return;
  const bib = ref.kind === 'bib';
  const entries = bib ? findBibEntries(pages, ref.nums) : [];
  const target = bib ? null : findTargetCaption(pages, ref);
  function showEntry(entry) {
    render(pop, html`<div class="pop-head">
        <span class="badge badge-accent">${bib ? ref.raw : ref.label}</span>
        ${entry ? `第 ${entry.page} 页` : ''}
        <button class="icon-btn" data-close aria-label="关闭">×</button>
      </div>
      ${entries.length > 1 ? html`<div class="row ref-entries">${entries.map(item => html`<button class="btn btn-sm ${item === entry ? 'active' : ''}" data-ref="${item.num}">[${item.num}]</button>`)}</div>` : ''}
      <div class="pop-body">${entry ? entry.text || entry.snippet : '未找到对应的参考文献、图表或公式。'}</div>
      ${entry ? html`<div class="pop-actions">
        <button class="btn btn-sm btn-primary" data-ref-jump>${bib ? '跳到参考文献页' : `跳到第 ${entry.page} 页（可一键返回）`}</button>
        ${bib ? html`<button class="btn btn-sm" data-ref-ai>AI 简述这篇引用在本文的作用</button>` : ''}
      </div>` : ''}`);
    placePopover(rect);
    $('[data-close]', pop).onclick = hidePopover;
    if (!entry) return;
    $$('[data-ref]', pop).forEach(b => b.onclick = () => showEntry(entries.find(item => item.num === Number(b.dataset.ref))));
    $('[data-ref-jump]', pop).onclick = () => { hidePopover(); navigatePdf(entry.page, entry); };
    if (bib) $('[data-ref-ai]', pop).onclick = () => {
      hidePopover();
      ensureAssistant();
      const context = findCitingContexts(pages, entry.num).join('\n');
      const anchor = makePdfAnchor({ page: entry.page, quote: entry.text, rects: [entry.rect] });
      R.assistant.runAction('ask', { quote: entry.text, anchor, context }, {
        question: `请根据给出的文献条目和正文引用语境，简述文献 [${entry.num}] 在本文中的作用。证据不足时请明确说明。`,
      });
    };
  }
  showEntry(bib ? entries.find(item => item.num === ref.primary) || entries[0] : target);
}

function jumpTo(anchor, quote) {
  if (!anchor) { toast('这条记录没有原文位置'); return; }
  if (narrow.matches) toggleAssistant(false);
  if (anchor.kind === 'pdf') {
    if (R.view !== 'pdf') { toast('这条位置在 PDF 里，这篇论文现在没有 PDF'); return; }
    navigatePdf(anchor.page, { rect: anchor.rects?.[0] });
    for (const rect of anchor.rects?.slice(1) || []) flashRegion(anchor.page, rect);
    return;
  }
  if (anchor.kind === 'text') {
    if (R.view !== 'text') { toast('这条标注是在旧的文本视图里做的，PDF 里无法定位'); return; }
    jumpText(anchor, quote);
  }
}
function flashRegion(page, rect) {
  const pageEl = document.querySelector(`.pdf-page[data-page="${page}"]`);
  if (!pageEl) return;
  const box = document.createElement('div'); box.className = 'region-box region-flash';
  box.style.left = (rect.x * 100) + '%'; box.style.top = (rect.y * 100) + '%'; box.style.width = (rect.w * 100) + '%'; box.style.height = (rect.h * 100) + '%';
  pageEl.append(box);
  setTimeout(() => box.remove(), 2200);
}

function jumpText(anchor, quote) {
  const loc = resolveTextAnchor(R.text, anchor) || (quote ? locateQuote(R.text, quote) : null);
  if (!loc) { toast('原文片段已变化，请按引用内容查找'); return; }
  const block = $$('#article [data-start]').find(b => Number(b.dataset.start) <= loc.start && Number(b.dataset.end) >= loc.start);
  if (!block) return;
  block.scrollIntoView({ block: 'center', behavior: 'smooth' });
  block.style.transition = 'background .3s'; block.style.background = 'var(--accent-soft)';
  setTimeout(() => { block.style.background = ''; }, 1200);
}

// ---------- region capture (figure / formula screenshot) ----------
function setRegionMode(on) {
  if (!R) return;
  if (on && (R.view !== 'pdf' || !R.pdf)) { toast('截图提问只在 PDF 视图里可用'); return; }
  R.regionMode = !!on;
  document.body.classList.toggle('region-mode', R.regionMode);
  const b = $('#regionBtn'); if (b) { b.setAttribute('aria-pressed', String(R.regionMode)); b.classList.toggle('active', R.regionMode); }
  if (R.regionMode) { clearSelection(); hidePopover(); toast('在 PDF 上拖一个框，框住图、表或公式'); }
  else if (R.regionBox) { R.regionBox.remove(); R.regionBox = null; }
}

function regionPointerDown(e) {
  if (!R || !R.regionMode || e.button !== 0) return;
  const pageEl = e.target.closest('.pdf-page');
  if (!pageEl) return;
  e.preventDefault();
  const pr = pageEl.getBoundingClientRect();
  const box = document.createElement('div'); box.className = 'region-box';
  pageEl.append(box);
  if (R.regionBox) R.regionBox.remove();
  R.regionBox = box;
  const start = { x: e.clientX - pr.left, y: e.clientY - pr.top };
  const update = ev => {
    const x = Math.max(0, Math.min(pr.width, ev.clientX - pr.left)), y = Math.max(0, Math.min(pr.height, ev.clientY - pr.top));
    const l = Math.min(start.x, x), t = Math.min(start.y, y), w = Math.abs(x - start.x), h = Math.abs(y - start.y);
    box.style.left = l + 'px'; box.style.top = t + 'px'; box.style.width = w + 'px'; box.style.height = h + 'px';
    return { x: l / pr.width, y: t / pr.height, w: w / pr.width, h: h / pr.height, px: { l, t, w, h } };
  };
  update(e);
  const move = ev => update(ev);
  const up = async ev => {
    document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up);
    const rect = update(ev);
    if (rect.px.w < 12 || rect.px.h < 12) { box.remove(); R.regionBox = null; return; }
    setRegionMode(false);
    R.regionBox = box;
    await attachRegion(Number(pageEl.dataset.page), rect, box);
  };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
}

// A framed region becomes an attachment in the assistant's ask box; the question is typed there.
async function attachRegion(page, rect, box) {
  let dataUrl = null;
  try { dataUrl = await R.pdf.renderRegion(page, rect); } catch (err) { console.error(err); }
  box.remove(); if (R) R.regionBox = null;
  if (!R) return;
  if (!dataUrl) { toast('截图失败', { type: 'error' }); return; }
  const thumb = await makeThumb(dataUrl, 360);
  const anchor = { kind: 'pdf', page, quote: '', prefix: '', suffix: '', rects: [{ x: rect.x, y: rect.y, w: rect.w, h: rect.h }], region: true };
  ensureAssistant();
  R.assistant.attachImage({ dataUrl, thumb, anchor, page, pageText: R.pdf.pageText(page) });
  flashRegion(page, rect);
}

function makeThumb(dataUrl, maxW) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxW / img.width);
      const c = document.createElement('canvas'); c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL('image/jpeg', 0.72));
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

// ---------- session end ----------
async function endReading() {
  const paper = R.paper;
  const choice = await choiceDialog({ title: '结束本次阅读', message: '这次读到哪一步？会记入阅读会话，并决定论文状态。', choices: [
    { id: 'finished', label: '读完了', desc: '论文标为「已读完」，接着去写复盘' },
    { id: 'partial', label: '读了一部分', desc: '保持「阅读中」，下次从这里继续' },
    { id: 'parked', label: '先放着', desc: '标为「搁置」，从首页移到论文库' },
  ] });
  if (!choice) return;
  const s = store.state;
  endSession(s, paper.id, choice);
  paper.status = choice === 'finished' ? 'read' : choice === 'parked' ? 'parked' : 'reading';
  s.events.push(newEvent({ paperId: paper.id, action: 'session_end', scope: 'paper', response: choice, status: 'done' }));
  savePosition.flush();
  store.save();
  location.hash = choice === 'finished' ? '#/review/' + paper.id : '#/home';
}

// ---------- position persistence ----------
const savePosition = debounce((leaving = false) => {
  if (!R || R.restoring) return;
  // The store can reconcile a new object while a scroll is pending. Respect
  // a different checkpoint on reload, but continue tracking ordinary scrolls.
  if (leaving && R.position.page !== R.paper.readerPos?.page) return;
  const doc = $('#doc');
  if (!doc) return;
  const pos = R.position = R.paper.readerPos || (R.paper.readerPos = {});
  if (R.view === 'pdf' && R.pdf) {
    const point = R.pdf.readingPoint();
    if (!point) return;
    pos.page = point.page.num;
    pos.fraction = point.fraction;
    delete pos.scrollTop;
    pos.zoom = R.pdf.zoom;
  }
  else pos.textScroll = doc.scrollTop;
  touchSession(store.state, R.paper.id);
  store.save();
}, 900);

// ---------- wiring ----------
function wire() {
  const on = (target, type, fn, opts) => { target.addEventListener(type, fn, opts); R.off.push(() => target.removeEventListener(type, fn, opts)); };
  on(narrow, 'change', () => { R.drawerOpen = false; applyLayout(); });
  on(window, 'pagehide', () => savePosition.flush(true));
  on(document, 'click', e => {
    if (!e.target.closest('#readMore summary')) $('#readMore').open = false;
  });
  $('#drawerShade').onclick = () => toggleAssistant(false);
  $('#editMeta').onclick = () => $('#rTitle').click();
  for (const [act, glyph] of [['note', 'note'], ['highlight', 'highlight']]) {
    const button = $('[data-act="' + act + '"]', $('#selToolbar'));
    if (!button.querySelector('svg')) button.insertAdjacentHTML('afterbegin', String(icon(glyph, 15)) + ' ');
  }
  on(document, 'mouseup', onMouseUp);
  on(document, 'selectionchange', onSelectionChange);
  on(document, 'mousedown', e => { if (!e.target.closest('#selToolbar')) { /* keep popover unless clicking outside it */ if (!e.target.closest('#popover') && !e.target.closest('dialog')) { const pop = $('#popover'); if (!pop.hidden && !pop.querySelector('textarea')) hidePopover(); } } });
  on($('#selToolbar'), 'mousedown', e => e.preventDefault());
  render($('#highlightColors'), colorChoices(null, true));
  on($('#selToolbar'), 'click', e => {
    const b = e.target.closest('button');
    if (b) act(b.dataset.act || 'highlight', b.dataset.color);
  });
  on(document, 'keydown', onKey);
  on($('#doc'), 'scroll', () => savePosition(), { passive: true });
  on($('#doc'), 'click', e => {
    const bar = e.target.closest('[data-tr], [data-src]');
    if (bar) { onTextBarClick(bar); return; }
    const marker = e.target.closest('.pdf-marker');
    if (marker) { e.preventDefault(); markerPopover(marker.dataset.ids.split(','), marker.getBoundingClientRect()); return; }
    const mark = e.target.closest('mark[data-notes]');
    if (mark) { const ids = mark.dataset.notes.split(','); if (ids.length > 1) markerPopover(ids, mark.getBoundingClientRect()); else { const n = store.state.notes.find(x => x.id === ids[0]); if (n) noteCard(n, mark.getBoundingClientRect()); } return; }
    if (R.regionMode || !e.target.closest('.pdf-page') || !window.getSelection()?.isCollapsed) return;
    // Highlights sit under the selectable text layer so dragging through them still works.
    const hl = document.elementsFromPoint(e.clientX, e.clientY).find(el => el.matches('.pdf-hl'));
    if (hl) { const n = store.state.notes.find(x => x.id === hl.dataset.note); if (n) noteCard(n, hl.getBoundingClientRect()); return; }
    const ref = referenceAtClick(e);
    if (ref) previewReference(ref, { left: e.clientX, top: e.clientY - 6, bottom: e.clientY + 6 });
  });
  $('#rTitle').onclick = () => editPaperModal(R.paper.id, p => {
    const t = $('#rTitle');
    if (!t) return;
    t.title = p.title + ' · 编辑论文信息';
    render(t, html`${p.title}<small>${PAPER_STATUS[p.status]}${p.demo ? ' · 教学示例' : ''}${p.noAI ? ' · 不发 AI' : ''}</small>`);
  });
  $('#backBtn').onclick = navigateBack;
  $('#outlineBtn').onclick = () => setPanel($('#outlinePanel').hidden ? 'outline' : '');
  $('#searchBtn').onclick = () => setPanel($('#searchPanel').hidden ? 'search' : '');
  $$('[data-panel-close]').forEach(b => b.onclick = () => setPanel());
  $('#searchInput').oninput = queueSearch;
  $('#searchInput').onkeydown = e => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    moveSearch(e.shiftKey ? -1 : 1);
  };
  $('#searchPrev').onclick = () => moveSearch(-1);
  $('#searchNext').onclick = () => moveSearch(1);
  $('#nightBtn').onclick = () => {
    const settings = store.state.settings;
    settings.pdfNight = !$('#doc').classList.contains('pdf-dark-page');
    setNightMode(settings.pdfNight);
    store.save();
  };
  $('#regionBtn').onclick = () => setRegionMode(!R.regionMode);
  on($('#doc'), 'pointerdown', regionPointerDown);
  $('#focusBtn').onclick = () => { R.focus = !R.focus; applyLayout(); };
  $('#assistantRail').onclick = () => toggleAssistant(document.body.classList.contains('assistant-hidden'));
  const tb = $('#transBtn'); if (tb) { tb.onclick = onTransBtn; $('#transStop').onclick = () => { if (R.tr.running) R.tr.running.abort(); }; $('#transMenu').onclick = onTransMenu; }
  $('#endBtn').onclick = endReading;
  $('#prevPage').onclick = () => R.pdf.goTo(R.pdf.current - 1);
  $('#nextPage').onclick = () => R.pdf.goTo(R.pdf.current + 1);
  $('#pager').onclick = e => {
    const zoom = e.target.closest('[data-zoom]')?.dataset.zoom;
    if (!zoom || !R.pdf) return;
    if (zoom === 'auto' || zoom === 'fit') R.pdf.setZoom(zoom);
    else R.pdf.zoomStep(Number(zoom));
    savePosition();
  };
  $('#pageInput').onchange = e => {
    const n = Number(e.target.value);
    if (Number.isInteger(n) && R.pdf && n >= 1 && n <= R.pdf.pageCount) R.pdf.goTo(n);
    else if (R.pdf) updatePager();
  };
  $('#pageInput').onkeydown = e => {
    if (e.key !== 'Enter' || !R.pdf) return;
    // Pressing Enter on the existing value does not fire a change event.
    if (Number(e.target.value) === R.pdf.current) R.pdf.goTo(R.pdf.current);
    e.target.blur();
  };
  // divider drag
  const divider = $('#divider');
  let dragging = false;
  divider.onpointerdown = e => { if (e.button !== 0) return; dragging = true; divider.setPointerCapture(e.pointerId); document.body.classList.add('reader-resizing'); e.preventDefault(); };
  divider.onpointermove = e => { if (!dragging) return; const box = $('.reader-body').getBoundingClientRect(); store.state.layout.assistantWidth = Math.round(Math.max(320, Math.min(760, box.right - e.clientX))); applyLayout(); };
  const stop = () => { if (!dragging) return; dragging = false; document.body.classList.remove('reader-resizing'); store.save(); };
  divider.onpointerup = stop; divider.onpointercancel = stop; divider.onlostpointercapture = stop;
  divider.onkeydown = e => { if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return; e.preventDefault(); store.state.layout.assistantWidth = Math.max(320, Math.min(760, (store.state.layout.assistantWidth || 440) + (e.key === 'ArrowLeft' ? 20 : -20))); store.save(); applyLayout(); };
}

function onKey(e) {
  if (!R) return;
  if (!$('#modal').open && !$('#pdfTools').hidden && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    setPanel('search');
    return;
  }
  if (e.key === 'Escape' && $('#readMore').open) { $('#readMore').open = false; $('#readMore summary').focus(); return; }
  if (e.key === 'Escape' && R.drawerOpen && $('#popover').hidden && !$('#modal').open) { toggleAssistant(false); return; }
  if (e.key === 'Escape' && (!$('#searchPanel').hidden || !$('#outlinePanel').hidden)) { setPanel(); return; }
  if (e.key === 'Escape') { clearSelection(); hidePopover(); hideToolbar(); if (R.regionMode) setRegionMode(false); if (R.regionBox) { R.regionBox.remove(); R.regionBox = null; } if (R.focus) { R.focus = false; applyLayout(); } return; }
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
  if (e.target.closest('input, textarea, select, [contenteditable]') || $('#modal').open) return;
  const k = e.key.toLowerCase();
  if (k === '/') { e.preventDefault(); ensureAssistant(); R.assistant.focusAsk(R.sel); return; }
  if (k === 'f') { e.preventDefault(); R.focus = !R.focus; applyLayout(); return; }
  if (k === 'i') { e.preventDefault(); setRegionMode(!R.regionMode); return; }
  const map = { t: 'translate', e: 'explain', q: 'ask', h: 'highlight', b: 'note', s: 'summarize' };
  if (map[k]) { if (!R.sel && k !== 'q') return; e.preventDefault(); act(map[k]); }
}
