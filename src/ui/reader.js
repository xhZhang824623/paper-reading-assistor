import { legacyFraction } from '../domain/legacy-position.js';
import {
  readerHeader,
  updateZoomLabel,
  updatePager,
  bindPaging,
  renderFilmstripCards,
  scrollFilmstripToPage,
} from './reader-controls.js';
import { listeners } from './controls.js';
import { placeTools } from './reading-model.js';
import { composeNote } from './note-composer.js';
import { icon } from './icons.js';
// Chromeless Reader V4: Full-screen cotton paper canvas + Top Dynamic Reading Island (with Page Filmstrip Scrubber)
// + Contextual Selection Popover + Region Crop-to-PiP Floating Magnetic Cards + Frameless Dual-Paper Split View
// + Zero-CLS Floating Glass Outline/Notes/Review/Discussion Sheets.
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
import {
  paragraphize, makeTextAnchor, resolveTextAnchor, marksForParagraph, segmentText, makePdfAnchor,
  locateQuote, dehyphenate, HIGHLIGHT_COLORS, highlightColorMeta, detectReferenceAt, findBibEntries,
  findCitingContexts, findTargetCaption, searchPage,
} from '../domain/anchors.js';
import { ensureSession, endSession, touchSession } from '../domain/session.js';
import { editKnowledgeModal } from './knowledge.js';
import { DEMO_TEXT } from '../data/demo-paper.js';
import { editPaperModal } from './paper-edit.js';
import { renderMath } from './math.js';
import { lookupWord, isSingleWord } from './dictionary.js';
import { addToVocab, findVocab, sentenceAround } from '../domain/vocab.js';
import { isShortPhrase } from '../ai/prompts.js';
import { newEvent as mkEvent } from '../state/schema.js';
import { readV4Prefs, writeV4Prefs, normalizeCropRect } from './v4-state.js';
import {
  pinRegionCrop,
  pinWholePage,
  pinNoteCard,
  pinReviewCard,
  getPinnedPagesForPaper,
  getPinnedRegionsForPage,
} from './pip-cards.js';
import { createSplitReader } from './split-reader.js';
import { openCommandPalette } from './command-palette.js';

let R = null;
let readerLoadSeq = 0;
const narrow = matchMedia('(max-width: 960px)');

const notesFor = id => store.state.notes.filter(n => n.paperId === id);
const unclearEventsFor = id => (store.state.events || []).filter(e => e.paperId === id && e.feedback === 'unclear');
const textOf = paper => paper.excerptText || (paper.demo ? DEMO_TEXT : '');

function captureReaderTask() {
  if (!R) return null;
  return {
    reader: R,
    seq: R.loadSeq,
    paper: R.paper,
    paperId: R.paper?.id,
    paperTitle: R.paper?.title,
    pdf: R.pdf,
  };
}

function isReaderTaskAlive(snap, requirePdf = true) {
  if (!snap || !R) return false;
  if (R !== snap.reader || R.loadSeq !== snap.seq || R.paper?.id !== snap.paperId) return false;
  if (requirePdf && (!snap.pdf || snap.pdf.destroyed || R.pdf !== snap.pdf)) return false;
  return true;
}

export function getActiveReaderController() {
  return R;
}

export function getActivePdfIfMatches(paperId) {
  return R && R.paper?.id === paperId && R.pdf ? R.pdf : null;
}

export function dismissActiveSheetsForPip() {
  if (!R) return;
  setPanel();
  if (R.sheetOpen) toggleAssistant(false);
}

export function jumpActiveReaderToCard(card) {
  if (!card) return;
  if (R && R.paper?.id === card.paperId) {
    if (R.view === 'pdf' && R.pdf && card.page) {
      navigatePdf(card.page, { rect: card.rect, recordHistory: true });
      return;
    }
    if (card.noteId) {
      const n = store.state.notes.find(x => x.id === card.noteId);
      if (n?.anchor) { jumpTo(n.anchor, n.quote); return; }
    }
    return;
  }
  const targetHash = card.page
    ? `#/read/${encodeURIComponent(card.paperId)}/page/${card.page}`
    : `#/read/${encodeURIComponent(card.paperId)}`;
  location.hash = targetHash;
}

export function triggerActivePipCropMode() {
  if (!R) return;
  setPipCropMode(!R.pipCropMode);
}

export function triggerActiveSplitView(paperId = null, page = null) {
  return runSplitToggle(paperId, page);
}

async function runSplitToggle(paperId = null, page = null) {
  if (!R?.split) return false;
  const reader = R;
  const task = paperId ? R.split.open(paperId, page) : R.split.toggle();
  syncSplitLayout();
  try {
    await task;
  } catch (err) {
    console.error(err);
  } finally {
    if (R === reader) syncSplitLayout();
  }
  return R === reader && R.split ? R.split.isOpen() : false;
}

export async function show(container, { id, sub = null, target = null }) {
  const paper = paperById(id);
  if (!paper) {
    render(container, html`<div class="page"><div class="empty">找不到这篇论文。<a href="#/library">回到论文库</a></div></div>`);
    return;
  }
  const s = store.state;
  s.current.paperId = id;
  paper.lastOpenedAt = new Date().toISOString();
  if (paper.status === 'inbox') paper.status = 'reading';
  ensureSession(s, id);
  store.save();

  const prefs = readV4Prefs();
  const loadSeq = ++readerLoadSeq;

  R = {
    loadSeq,
    paper,
    container,
    view: paper.demo ? 'text' : paper.hasPdf ? 'pdf' : 'text',
    pdf: null,
    split: null,
    sel: null,
    focus: false,
    sheetOpen: false, // Chromeless V4: floating glass sheet closed by default so 95%+ canvas belongs to paper & PiP!
    filmstripOpen: !!prefs.filmstripOpen,
    filmThumbs: new Map(),
    filmQueue: [],
    filmInFlight: new Set(),
    filmObserver: null,
    sectionByPage: new Map(),
    pipCropMode: false,
    regionMode: false,
    cropGestureCtrl: null,
    regionBox: null,
    off: [],
    assistant: null,
    text: '',
    paras: [],
    textSource: 'none',
    pageParas: {},
    history: [],
    tr: { map: {}, meta: null, running: null, loaded: false },
  };

  R.position = paper.readerPos || (paper.readerPos = {});
  render(container, html`<div class="reader chromeless-reader">
    ${readerHeader(paper, { filmstripOpen: R.filmstripOpen })}
    <div class="crop-mode-banner" id="cropModeBanner" hidden>
      <span id="cropModeText">⚲ 框选钉图模式：在任意 PDF 页面拖拽框选图表、表格或公式，即刻生成画中画悬浮钉卡</span>
      <button type="button" class="btn btn-sm btn-ghost" id="cancelCropModeBtn">取消 (Esc)</button>
    </div>
    <div class="reader-body">
      <div class="reader-stage" id="readerStage">
        <div class="doc-column">
          <div class="doc" id="doc"></div>
        </div>
        <div class="split-column" id="splitPane" hidden></div>
      </div>

      <!-- 边缘悬浮抽屉（Floating Glass Popover Sheets · 0 CLS 零像素水平偏移） -->
      <nav class="pdf-panel floating-glass-sheet" id="outlinePanel" aria-label="目录大纲" hidden>
        <div class="row-between"><strong id="outlineTitle">目录大纲</strong><button type="button" class="icon-btn" aria-label="关闭目录" data-panel-close>×</button></div>
        <div id="outlineItems"></div>
      </nav>
      <div class="pdf-panel floating-glass-sheet" id="searchPanel" role="search" hidden>
        <input type="search" id="searchInput" placeholder="搜索整篇 PDF" aria-label="搜索整篇 PDF">
        <span class="small muted" aria-live="polite" id="searchCount"></span>
        <button type="button" class="icon-btn" id="searchPrev" aria-label="上一个" title="上一个 (Shift + Enter)">↑</button>
        <button type="button" class="icon-btn" id="searchNext" aria-label="下一个" title="下一个 (Enter)">↓</button>
        <button type="button" class="icon-btn" data-panel-close aria-label="关闭搜索">×</button>
      </div>
      <div class="reader-divider" id="divider" role="separator" aria-orientation="vertical" tabindex="0" aria-label="调整悬浮抽屉宽度" hidden></div>
      <aside class="assistant floating-assistant-sheet" id="assistant"></aside>
      <button type="button" id="drawerShade" aria-label="收起悬浮抽屉" tabindex="-1"></button>
    </div>
  </div>`);

  R.split = createSplitReader({
    host: $('#splitPane'),
    primaryPaper: () => R?.paper || paper,
    getPrimaryPage: () => R?.pdf?.current || 1,
    onSwapToPrimary: (nextPaperId, nextPage) => {
      location.hash = `#/read/${encodeURIComponent(nextPaperId)}/page/${nextPage}`;
    },
    onClose: () => syncSplitLayout(),
  });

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
    onEditNote: (note, rect) => editAnnotation({ note, rect }),
    onNotesChanged: refreshMarks,
    onRefresh: refreshMarkers,
  });

  wire();
  const reader = R;
  await showDoc();
  if (R !== reader) return;

  // Handle pending command-palette triggers
  if (window.__v4PendingPipCrop) {
    window.__v4PendingPipCrop = false;
    setPipCropMode(true);
  }
  if (window.__v4PendingSplit) {
    const sp = window.__v4PendingSplit;
    window.__v4PendingSplit = null;
    await runSplitToggle(sp.paperId, sp.page);
  }

  const parts = location.hash.split('/');
  const intent = sub || (parts[3] ? decodeURIComponent(parts[3]) : '');
  const targetId = target || (parts[4] ? decodeURIComponent(parts[4]) : '');
  if (intent === 'notes' || intent === 'questions') {
    toggleAssistant(true);
    R.assistant.openNotes(intent === 'questions' ? 'question' : 'all');
    history.replaceState(null, '', '#/read/' + encodeURIComponent(id));
  } else if (intent === 'review') {
    toggleAssistant(true);
    R.assistant.setTab('review');
    history.replaceState(null, '', '#/read/' + encodeURIComponent(id));
  } else if (intent === 'note' && targetId) {
    const note = store.state.notes.find(n => n.id === targetId && n.paperId === id);
    if (note) {
      if (!narrow.matches) {
        toggleAssistant(true);
        R.assistant.showNote(note.id);
      }
      if (note.anchor) jumpTo(note.anchor, note.quote);
    }
    history.replaceState(null, '', '#/read/' + encodeURIComponent(id));
  } else if (intent === 'event' && targetId) {
    const ev = store.state.events.find(e => e.id === targetId && e.paperId === id);
    if (ev) {
      if (!narrow.matches) {
        toggleAssistant(true);
        R.assistant.showEvent(ev.id);
      }
      if (ev.anchor) jumpTo(ev.anchor, ev.quote);
    }
    history.replaceState(null, '', '#/read/' + encodeURIComponent(id));
  } else if (intent === 'knowledge' && targetId) {
    const k = store.state.knowledge.find(x => x.id === targetId && x.paperId === id);
    if (k) {
      const ev = k.sourceEventId ? store.state.events.find(e => e.id === k.sourceEventId) : null;
      const ctxAnchor = k.contexts?.find(c => c.paperId === id && c.anchor)?.anchor || null;
      const anchor = ev?.anchor || ctxAnchor;
      const page = anchor?.page || k.contexts?.find(c => c.paperId === id && c.page)?.page || null;
      if (anchor && (anchor.rects?.length || anchor.kind === 'text')) jumpTo(anchor, k.term);
      else if (page && R.pdf) navigatePdf(Number(page), { recordHistory: true });
    }
    history.replaceState(null, '', '#/read/' + encodeURIComponent(id));
  } else if (intent === 'page' && targetId) {
    const pNum = Number(targetId);
    if (Number.isInteger(pNum) && pNum >= 1 && R.pdf) navigatePdf(pNum, { recordHistory: true });
    history.replaceState(null, '', '#/read/' + encodeURIComponent(id));
  } else if (intent === 'paste' || location.hash.endsWith('/paste')) {
    pasteModal();
  }
}

export async function destroy() {
  if (!R) return;
  cancelCropMode();
  disconnectFilmstripObserver(R);
  onSelectionChangeDebounced.cancel();
  savePosition.flush && savePosition.flush();
  clearTimeout(R.searchTimer);
  document.body.dataset.theme = store.state.settings.theme || 'light';
  for (const off of R.off) off();
  if (R.split) R.split.destroy();
  if (R.pdf) R.pdf.destroy();
  if (R.tr && R.tr.running) R.tr.running.abort();
  if (R.assistant) R.assistant.destroy();
  R.disposeEdit?.();
  hideToolbar();
  hidePopover();
  document.body.classList.remove('assistant-hidden', 'reader-focus', 'reader-resizing', 'region-mode', 'pip-crop-mode');
  R = null;
}

function toggleAssistant(visible) {
  if (!R) return;
  if (visible) {
    R.focus = false;
    setPanel();
  }
  R.sheetOpen = !!visible;
  applyLayout();
}

function syncSplitLayout() {
  if (!R) return;
  const isSplit = !!R.split?.isOpen();
  const stage = $('#readerStage');
  if (stage) stage.classList.toggle('is-split', isSplit);
  const btn = $('#splitViewBtn');
  if (btn) {
    btn.classList.toggle('active', isSplit);
    btn.setAttribute('aria-pressed', String(isSplit));
  }
}

function applyLayout() {
  if (!R) return;
  const l = store.state.layout;
  document.documentElement.style.setProperty('--assistant-w', Math.max(340, Math.min(680, l.assistantWidth || 420)) + 'px');
  const open = !R.focus && !!R.sheetOpen;
  document.body.classList.toggle('assistant-hidden', !open);
  const rail = $('#assistantRail');
  if (rail) rail.setAttribute('aria-expanded', String(open));
  const dockToggle = $('#sideToggle');
  if (dockToggle) dockToggle.setAttribute('aria-expanded', String(open || !$('#outlinePanel')?.hidden));
  const divider = $('#divider');
  if (divider) divider.hidden = !open || narrow.matches;
  document.body.classList.toggle('reader-focus', !!R.focus);
  const f = $('#focusBtn');
  if (f) {
    f.title = R.focus ? '退出专注模式 (F)' : '沉浸专注模式 (F)';
    f.setAttribute('aria-pressed', String(R.focus));
  }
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

// ---------- Filmstrip & Section Indicator ----------
function syncCurrentSectionBadge() {
  if (!R?.pdf) return;
  const secEl = $('#islandSection');
  if (!secEl) return;
  const cur = R.pdf.current;
  let label = R.sectionByPage.get(cur) || '';
  if (!label && R.outline?.length) {
    for (const entry of R.outline) {
      if (entry.page <= cur) label = entry.title;
      else break;
    }
  }
  if (label) {
    secEl.textContent = label.length > 16 ? label.slice(0, 15) + '…' : label;
    secEl.hidden = false;
  } else {
    secEl.hidden = true;
  }
}

function disconnectFilmstripObserver(reader = R) {
  if (!reader) return;
  if (reader.filmObserver) {
    reader.filmObserver.disconnect();
    reader.filmObserver = null;
  }
  reader.filmQueue.length = 0;
}

function insertFilmThumbDom(num, url) {
  const card = $(`#filmstripTrack [data-film-page="${num}"]`);
  if (!card) return;
  const existingImg = $('img.film-thumb', card);
  if (existingImg) {
    if (existingImg.getAttribute('src') !== url) existingImg.src = url;
    return;
  }
  const wrap = document.createElement('div');
  wrap.className = 'film-thumb-wrap';
  const img = document.createElement('img');
  img.className = 'film-thumb';
  img.src = url;
  img.alt = `P.${String(num).padStart(2, '0')}`;
  wrap.append(img);
  const top = $('.film-top', card);
  if (top) top.after(wrap);
  else card.prepend(wrap);
}

function enqueueFilmPages(pages, front = false) {
  if (!R?.pdf || !R.filmstripOpen) return;
  const total = R.pdf.pageCount;
  const items = front ? [...pages].reverse() : pages;
  for (const rawNum of items) {
    const num = Number(rawNum);
    if (!Number.isInteger(num) || num < 1 || num > total) continue;
    if (R.filmThumbs.has(num) || R.filmInFlight.has(num)) continue;
    const existingIdx = R.filmQueue.indexOf(num);
    if (front) {
      if (existingIdx >= 0) R.filmQueue.splice(existingIdx, 1);
      R.filmQueue.unshift(num);
    } else if (existingIdx < 0) {
      R.filmQueue.push(num);
    }
  }
  pumpFilmThumbQueue();
}

function pumpFilmThumbQueue() {
  const snap = captureReaderTask();
  if (!snap?.pdf || !snap.reader.filmstripOpen) return;
  const MAX_CONCURRENCY = 2;
  while (snap.reader.filmInFlight.size < MAX_CONCURRENCY && snap.reader.filmQueue.length > 0) {
    const num = snap.reader.filmQueue.shift();
    if (!num || snap.reader.filmThumbs.has(num) || snap.reader.filmInFlight.has(num)) continue;
    snap.reader.filmInFlight.add(num);
    (async () => {
      try {
        const url = await snap.pdf.renderPageImage(num, { maxWidth: 210, quality: 0.62 });
        if (!url || !isReaderTaskAlive(snap)) return;
        snap.reader.filmThumbs.set(num, url);
        insertFilmThumbDom(num, url);
      } catch {} finally {
        snap.reader.filmInFlight.delete(num);
        if (isReaderTaskAlive(snap) && snap.reader.filmstripOpen) {
          pumpFilmThumbQueue();
        }
      }
    })();
  }
}

function scheduleVisibleAndNeighborFilmThumbs(centerPage = null) {
  if (!R?.pdf || !R.filmstripOpen) return;
  const total = R.pdf.pageCount;
  const cur = Math.min(total, Math.max(1, Number(centerPage || R.pdf.current) || 1));
  const priority = [cur];
  for (let d = 1; d <= 5; d++) {
    if (cur - d >= 1) priority.push(cur - d);
    if (cur + d <= total) priority.push(cur + d);
  }
  const track = $('#filmstripTrack');
  if (track && track.clientWidth > 0) {
    const minX = track.scrollLeft - 380;
    const maxX = track.scrollLeft + track.clientWidth + 380;
    for (const card of $$('.filmstrip-card[data-film-page]', track)) {
      if (card.offsetLeft + card.offsetWidth >= minX && card.offsetLeft <= maxX) {
        const p = Number(card.dataset.filmPage);
        if (p && !priority.includes(p)) priority.push(p);
      }
    }
  }
  enqueueFilmPages(priority, true);

  // For moderate-length papers (<= 60 pages), pre-warm remaining pages at low priority in background;
  // for 60+ / 100+ page long PDFs, rely strictly on IntersectionObserver + scroll + current-page neighborhood!
  if (total <= 60) {
    const rest = [];
    for (let i = 1; i <= total; i++) {
      if (!R.filmThumbs.has(i)) rest.push(i);
    }
    enqueueFilmPages(rest, false);
  }
}

function setupFilmstripLazyObserver() {
  if (!R?.pdf) return;
  disconnectFilmstripObserver(R);
  if (!R.filmstripOpen) return;
  const track = $('#filmstripTrack');
  if (!track) return;
  const snap = captureReaderTask();
  if (typeof IntersectionObserver !== 'undefined') {
    R.filmObserver = new IntersectionObserver(entries => {
      if (!isReaderTaskAlive(snap) || !snap.reader.filmstripOpen) return;
      const incoming = [];
      for (const en of entries) {
        if (en.isIntersecting) {
          const num = Number(en.target.dataset.filmPage);
          if (num && !snap.reader.filmThumbs.has(num)) incoming.push(num);
        }
      }
      if (incoming.length) enqueueFilmPages(incoming, true);
    }, { root: track, rootMargin: '0px 380px' });
    for (const card of $$('.filmstrip-card[data-film-page]', track)) {
      const num = Number(card.dataset.filmPage);
      if (num && !R.filmThumbs.has(num)) R.filmObserver.observe(card);
    }
  }
}

function refreshFilmstrip() {
  if (!R?.pdf) return;
  const track = $('#filmstripTrack');
  const prevScroll = track ? track.scrollLeft : 0;
  renderFilmstripCards({
    pdf: R.pdf,
    notes: notesFor(R.paper.id),
    unclearEvents: unclearEventsFor(R.paper.id),
    pinnedPages: getPinnedPagesForPaper(R.paper.id),
    sectionByPage: R.sectionByPage,
    thumbCache: R.filmThumbs,
  });
  if (track && prevScroll > 0) track.scrollLeft = prevScroll;
  if (R.filmstripOpen) {
    scrollFilmstripToPage(R.pdf.current);
    setupFilmstripLazyObserver();
    scheduleVisibleAndNeighborFilmThumbs(R.pdf.current);
  } else {
    disconnectFilmstripObserver(R);
  }
}

function toggleFilmstrip(forceOpen = null) {
  if (!R || R.view !== 'pdf' || !R.pdf) return;
  R.filmstripOpen = forceOpen !== null ? !!forceOpen : !R.filmstripOpen;
  writeV4Prefs({ filmstripOpen: R.filmstripOpen });
  const island = $('#dynamicIsland');
  const tray = $('#filmstripTray');
  const btn = $('#filmstripToggle');
  if (island) island.classList.toggle('is-expanded', R.filmstripOpen);
  if (tray) tray.hidden = !R.filmstripOpen;
  if (btn) btn.setAttribute('aria-expanded', String(R.filmstripOpen));
  if (R.filmstripOpen) {
    refreshFilmstrip();
    scrollFilmstripToPage(R.pdf.current);
    scheduleVisibleAndNeighborFilmThumbs(R.pdf.current);
  } else {
    disconnectFilmstripObserver(R);
  }
}

async function precomputeSectionLabels() {
  if (!R?.pdf) return;
  const reader = R;
  try {
    let outline = await reader.pdf.getOutlineItems();
    if (R !== reader) return;
    if (!outline.length && reader.pdf.pageCount <= 40) {
      const pages = await documentPages();
      if (R !== reader) return;
      outline = extractSmartOutline(pages.map(p => ({ ...p, paras: pageParas(p.page, p.lines) })));
    }
    if (R !== reader) return;
    if (outline.length) {
      reader.outline = outline;
      for (const entry of outline) {
        if (!reader.sectionByPage.has(entry.page)) {
          const short = entry.title.replace(/^\s*(section|chapter)\s+/i, '§').slice(0, 14);
          reader.sectionByPage.set(entry.page, short);
        }
      }
      syncCurrentSectionBadge();
      refreshFilmstrip();
    }
  } catch {}
}

// ---------- document views ----------
async function showDoc() {
  const doc = $('#doc');
  const paper = R.paper;
  if (R.pdf) { R.pdf.destroy(); R.pdf = null; }
  const rb = $('#regionBtn'); if (rb) rb.hidden = !(R.view === 'pdf' && paper.hasPdf);
  const pb = $('#pipCropBtn'); if (pb) pb.hidden = !(R.view === 'pdf' && paper.hasPdf);
  if (R.regionMode) setRegionMode(false);
  if (R.pipCropMode) setPipCropMode(false);
  const pager = $('#controls');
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
      onPageChange: () => {
        updatePager(R.pdf);
        if (R?.filmstripOpen) scheduleVisibleAndNeighborFilmThumbs(R.pdf.current);
        syncCurrentSectionBadge();
        R.assistant.updateContext();
        savePosition();
      },
      onRendered: num => drawPinnedCropAnchorsOnPage(num),
      onScale: () => updateZoomLabel(R.pdf),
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
    updateZoomLabel(R.pdf);
    R.pdf.setHighlights(notesFor(paper.id));
    refreshMarkers();
    R.pdf.setSide(renderSidePage);
    await loadTranslation();
    if (R?.pdf !== pdf) return;
    updateTransBar();
    if (Object.keys(R.tr.map).length) {
      try {
        await pdfParagraphs();
        if (R?.pdf !== pdf) return;
        if (paper.showTranslation && coverage() > 0) pdf.showSide(true);
        updateTransBar();
      } catch (error) { console.warn('译文排版失败', error); }
    }
    if (R?.pdf !== pdf) return;
    pager.hidden = false;
    $('#pager').hidden = false;
    $('#pdfTools').hidden = false;
    $('#nightBtn').hidden = false;
    $('#pageTotal').textContent = pdf.pageCount;

    const fraction = legacyFraction(pos, pdf.pages, store.state.layout, {
      width: window.innerWidth, height: window.innerHeight,
      scrollbar: doc.offsetWidth - doc.clientWidth,
    }, pdf.side);
    if (!Number.isFinite(pos.fraction) && pos.scrollTop > 0 && !pos.legacy) {
      const { sidebarCollapsed, assistantVisible, assistantWidth } = store.state.layout;
      pos.legacy = {
        page: pos.page || 1, scrollTop: pos.scrollTop, zoom: pos.zoom,
        layout: { sidebarCollapsed, assistantVisible, assistantWidth },
      };
    }
    if (pos.legacy) offerOldPosition(pdf, pos.legacy);
    pdf.restorePosition(pos.page || 1, fraction);
    updatePager(R.pdf);
    refreshFilmstrip();
    precomputeSectionLabels();
    R.restoring = false;
  } else {
    doc.className = 'doc text-mode';
    pager.hidden = true;
    $('#outlineBtn').hidden = true;
    $('#searchBtn').hidden = true;
    await loadTextSource();
    if (!R || R.paper !== paper || R.view !== 'text') return;
    renderText();
    updateTransBar();
    const pos = R.position;
    if (pos.textScroll) doc.scrollTop = pos.textScroll;
  }
}

function drawPinnedCropAnchorsOnPage(pageNum) {
  if (!R?.pdf) return;
  const pageObj = R.pdf.pages[pageNum - 1];
  if (!pageObj?.rendered) return;
  pageObj.el.querySelectorAll('.pdf-pip-anchor').forEach(n => n.remove());
  const pinned = getPinnedRegionsForPage(R.paper.id, pageNum);
  for (const c of pinned) {
    const tag = document.createElement('div');
    tag.className = 'pdf-pip-anchor';
    tag.style.left = Math.min(82, (c.rect.x + c.rect.w) * 100 - 12) + '%';
    tag.style.top = Math.max(1, c.rect.y * 100) + '%';
    tag.textContent = '⚲ 已钉在悬浮窗';
    pageObj.el.append(tag);
  }
}

async function loadTextSource() {
  R.textSource = textOf(R.paper) ? 'paste' : 'none';
  await loadTranslation();
}

async function loadTranslation() {
  if (R.tr.loaded) return;
  const paper = R.paper;
  try {
    const t = await dbGetTranslation(paper.id);
    if (t && t.map && R && R.paper === paper) { R.tr.map = t.map; R.tr.meta = t.meta || null; }
  } catch (err) { console.error(err); }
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
  const marks = notes.map(n => {
    const loc = resolveTextAnchor(text, n.anchor);
    return loc ? { id: n.id, kind: n.type, color: n.color, start: loc.start, end: loc.end } : null;
  }).filter(Boolean);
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
    toast('译文删除未确认，请重新加载后核对。' + err.message, { type: 'error' });
    return false;
  }
}

async function onTransMenu() {
  const paper = R.paper;
  const choice = await choiceDialog({
    title: '译文',
    message: R.tr.meta ? `已有译文：${R.tr.meta.model || ''} · ${fmtDateTime(R.tr.meta.at)}。鼠标放在译文段落上会标出对应的原文。` : '',
    choices: [
      { id: 'continue', label: '继续翻译', desc: '只翻译还没有译文的段落' },
      { id: 'redo', label: '重新翻译', desc: '丢弃已有译文，重新调用模型' },
      { id: 'clear', label: '删除译文', desc: '从本机删除这篇论文的译文' },
    ],
  });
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
  const actName = b.dataset.tr;
  if (actName === 'toggle') { paper.showTranslation = b.checked; store.save(); renderText(); updateTransBar(); }
  else if (actName === 'start') translateAll();
  else if (actName === 'stop') { if (R.tr.running) R.tr.running.abort(); }
  else if (actName === 'redo') {
    if (!await confirmDialog({ title: '重新翻译全文？', message: '已有的译文会被丢弃，重新调用模型翻译。', confirmText: '重新翻译', danger: true })) return;
    if (!await clearTranslation(paper)) return;
    translateAll();
  }
}

export function refreshActiveReaderMarks() {
  refreshMarks();
}

function refreshMarks() {
  if (!R) return;
  if (R.view === 'pdf' && R.pdf) {
    R.pdf.setHighlights(notesFor(R.paper.id));
    for (const p of R.pdf.pages) if (p.rendered) drawPinnedCropAnchorsOnPage(p.num);
    refreshFilmstrip();
  } else if (R.view === 'text') {
    const top = $('#doc').scrollTop;
    renderText();
    $('#doc').scrollTop = top;
  }
  refreshMarkers();
  if (R.assistant) R.assistant.refresh();
}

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

function noteCard(n) {
  hidePopover();
  toggleAssistant(true);
  R.assistant.showNote(n.id);
}

function markerPopover(ids, rect) {
  const notes = ids.map(id => store.state.notes.find(x => x.id === id)).filter(Boolean);
  const events = ids.map(id => store.state.events.find(x => x.id === id)).filter(Boolean);
  if (notes.length === 1 && !events.length) return noteCard(notes[0], rect);
  if (events.length === 1 && !notes.length) { toggleAssistant(true); R.assistant.showEvent(events[0].id); return; }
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
  pop.querySelectorAll('[data-event-id]').forEach(b => b.onclick = () => { hidePopover(); toggleAssistant(true); R.assistant.showEvent(b.dataset.eventId); });
}

// ---------- selection & contextual popover ----------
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
  if (!R || !$('#popover')?.hidden || !$('#cmdPalette')?.hidden || $('#modal')?.open) return;
  const tb = $('#selToolbar');
  R.assistant.updateContext();
  tb.hidden = false;
  const pos = placeTools(rect, { width: tb.offsetWidth, height: tb.offsetHeight }, { width: innerWidth, height: innerHeight });
  tb.style.left = pos.left + 'px';
  tb.style.top = pos.top + 'px';
  tb.dataset.placement = pos.top < rect.top ? 'above' : 'below';
}

function hideToolbar() { const tb = $('#selToolbar'); if (tb) tb.hidden = true; }

function clearSelection() {
  if (R) R.sel = null;
  window.getSelection()?.removeAllRanges();
  hideToolbar();
  R?.assistant?.updateContext();
}

function isFocusInsideOverlayInput() {
  const ae = document.activeElement;
  if (!ae || ae === document.body || ae === document.documentElement) return false;
  return Boolean(ae.closest('#popover, #assistant, #selToolbar, dialog, #cmdPalette'));
}

const onSelectionChangeDebounced = debounce(() => {
  if (!R) return;
  if ($('#modal')?.open || !$('#popover')?.hidden || !$('#cmdPalette')?.hidden || R.disposeEdit || R.pipCropMode || R.regionMode) {
    hideToolbar();
    return;
  }
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) {
    hideToolbar();
    if (!isFocusInsideOverlayInput()) {
      R.sel = null;
      R.assistant?.updateContext();
    }
    return;
  }
  const info = readSelection();
  if (info) { R.sel = info; showToolbar(info.bounding); }
}, 120);

function onSelectionChange() {
  if (!R) return;
  if ($('#modal')?.open || R.disposeEdit || R.pipCropMode || R.regionMode) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) {
    onSelectionChangeDebounced.cancel();
    hideToolbar();
    if (!isFocusInsideOverlayInput()) {
      R.sel = null;
      R.assistant?.updateContext();
    }
    return;
  }
  if (!$('#popover')?.hidden || !$('#cmdPalette')?.hidden) {
    hideToolbar();
    return;
  }
  onSelectionChangeDebounced();
}

function onMouseUp(e) {
  if (!e.target || e.target.nodeType !== 1) return;
  if (!R || R.pipCropMode || R.regionMode) return;
  if (R.disposeEdit || e.target.closest('#selToolbar, #popover, dialog, .assistant, .dynamic-island, .pdf-panel, .pip-card, #cmdPalette')) return;
  setTimeout(() => {
    if (!R || !$('#popover')?.hidden || !$('#cmdPalette')?.hidden) return;
    const sel = readSelection();
    if (sel) { R.sel = sel; showToolbar(sel.bounding); touchSession(store.state, R.paper.id); }
    else { R.sel = null; hideToolbar(); R.assistant.updateContext(); }
  }, 0);
}

// Graceful local contextual prompt builder when AI API Key is not configured!
function showNoKeyPromptPopover(sel) {
  const pop = $('#popover');
  const p = R.paper;
  const page = sel.anchor?.page ? `第 ${sel.anchor.page} 页` : '正文';
  const buildPrompt = mode => {
    const instruction = mode === 'math'
      ? '请逐步拆解上述选区中的数学符号定义、推导逻辑与物理/统计含义，并指出隐含假设。'
      : mode === 'critique'
        ? '请从审稿人与同领域研究者视角，指出该论断或实验设计的适用边界、潜在局限及可验证追问。'
        : '请结合上下文用清晰严谨的学术语言解读上述段落的核心机制、与前后文的逻辑关系及关键术语。';
    return [
      `【文献】${p.title}${p.authors ? ' (' + p.authors + (p.year ? ', ' + p.year : '') + ')' : ''}`,
      `【位置】${page}`,
      `【焦点选区】\n"${sel.quoteClean || sel.quote}"`,
      sel.context && sel.context !== sel.quote ? `【局部上下文】\n${sel.context}` : '',
      `【请求】\n${instruction}`,
    ].filter(Boolean).join('\n\n');
  };

  let curMode = 'explain';
  const renderCard = () => {
    const promptText = buildPrompt(curMode);
    render(pop, html`
      <div class="pop-head">
        <span class="badge badge-accent">✦ AI 学术解读</span>
        <span class="muted small">本机未配 API Key · 支持一键复制上下文 Prompt</span>
        <button type="button" class="icon-btn" data-close aria-label="关闭">×</button>
      </div>
      <div class="pop-body stack" style="gap:8px">
        <div class="seg" style="width:fit-content">
          <button type="button" data-pmode="explain" class="${curMode === 'explain' ? 'active' : ''}">核心机制解读</button>
          <button type="button" data-pmode="math" class="${curMode === 'math' ? 'active' : ''}">公式推导拆解</button>
          <button type="button" data-pmode="critique" class="${curMode === 'critique' ? 'active' : ''}">局限与审稿追问</button>
        </div>
        <textarea class="ai-fallback-prompt" rows="6" readonly aria-label="带上下文学术 Prompt">${promptText}</textarea>
      </div>
      <div class="pop-actions">
        <button type="button" class="btn btn-sm btn-primary" data-copy-prompt>复制带上下文 Prompt</button>
        <a class="btn btn-sm btn-ghost" href="#/settings">去设置填入 Key →</a>
      </div>`);
    placePopover(sel.bounding);
    $('[data-close]', pop).onclick = hidePopover;
    $$('[data-pmode]', pop).forEach(b => b.onclick = () => { curMode = b.dataset.pmode; renderCard(); });
    $('[data-copy-prompt]', pop).onclick = async () => {
      try {
        await navigator.clipboard.writeText(promptText);
        toast('已复制带上下文学术 Prompt，可直接粘贴到任意大模型对话', { type: 'ok' });
        hidePopover();
        clearSelection();
      } catch {
        $('textarea', pop)?.select();
        toast('已选中 Prompt 文本，请按 Ctrl/⌘+C 复制');
      }
    };
  };
  renderCard();
}

async function act(action, color = 'yellow') {
  const live = readSelection();
  if (live) R.sel = live;
  const sel = R.sel;
  if (!sel && action !== 'ask') { toast('先在原文中选中一段文字'); return; }
  const paper = R.paper;
  hideToolbar();

  if (action === 'ai-smart') {
    if (!paper.demo && !aiReady(store.state.settings)) {
      showNoKeyPromptPopover(sel);
      return;
    }
    ensureAssistant();
    R.assistant.runAction('explain', sel);
    return;
  }
  if (action === 'pin-selection') {
    const created = addNote('comment', sel, '', 'blue');
    clearSelection();
    pinNoteCard({ paper, note: created.note });
    return;
  }
  if (action === 'translate') return translatePopover(sel);
  if (action === 'explain' || action === 'summarize') { ensureAssistant(); R.assistant.runAction(action, sel); return; }
  if (action === 'ask') { ensureAssistant(); R.assistant.focusAsk(sel); return; }
  if (action === 'highlight') {
    const note = addNote('highlight', sel, '', color);
    clearSelection();
    if (note.ok) note.durable.then(() => toast('已高亮 · ' + highlightColorMeta(color).label, { type: 'ok' })).catch(() => {});
    return;
  }
  if (action === 'note') return editAnnotation({ selection: sel, rect: sel.bounding });
  if (action === 'question') return editAnnotation({ selection: sel, rect: sel.bounding, initialType: 'question' });
  if (action === 'copy') {
    const text = (sel.quoteClean || sel.quote || '').trim();
    clearSelection();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast('已复制原文片段', { type: 'ok' });
    } catch {
      toast('浏览器未允许剪贴板写入');
    }
    return;
  }
  if (action === 'english') {
    const term = (sel.quoteClean || sel.quote).replace(/\s+/g, ' ').trim().slice(0, 240);
    const sentence = sentenceAround(sel.context, term);
    const ctxSentence = sentence || term;
    const readerRef = R;
    editKnowledgeModal(null, () => { if (R && R === readerRef) R.assistant.refresh(); }, {
      kind: isSingleWordTerm(term) ? 'word' : 'phrase',
      paperId: paper.id,
      term,
      sourceQuote: sentence && sentence !== term ? sentence : '',
      contexts: (ctxSentence || sel.anchor?.page)
        ? [{ paperId: paper.id, sentence: ctxSentence, page: sel.anchor?.page || null, anchor: sel.anchor || null, at: new Date().toISOString() }]
        : [],
    });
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
  return { ...r, note: n };
}

function placePopover(rect) {
  onSelectionChangeDebounced.cancel();
  hideToolbar();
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
      const wireDict = () => {
        pop.querySelector('[data-close]').onclick = hidePopover;
        pop.querySelector('[data-ai]').onclick = () => aiTranslatePopover(sel);
        const vb = pop.querySelector('[data-vocab]');
        if (vb) vb.onclick = () => {
          const r = addToVocab(store.state, { term: entry.word, meaning: entry.translation.split('\n')[0], phonetic: entry.phonetic, paperId: R.paper.id, sentence, page: sel.anchor && sel.anchor.page, sourceEventId: ev.id });
          store.save(); R.assistant.refresh();
          toast(r.created ? `「${entry.word}」已加入生词本，明天开始复习` : `「${entry.word}」已在生词本，补充了这条出处`, { type: 'ok' });
          renderDict(true); wireDict();
        };
      };
      wireDict();
      return;
    }
  }
  return aiTranslatePopover(sel);
}

function aiTranslatePopover(sel) {
  if (!R.paper.demo && !aiReady(store.state.settings)) {
    return showNoKeyPromptPopover(sel);
  }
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
    const term = (sel.quoteClean || sel.quote).replace(/\s+/g, ' ').trim().slice(0, 240);
    const meaning = current && ['done', 'demo'].includes(current.status) ? current.response.replace(/\*\*/g, '').split('\n')[0].replace(/^本句中的意思[：:]\s*/, '').slice(0, 200) : '';
    const sentence = sentenceAround(sel.context, term);
    if (short) {
      const r = addToVocab(store.state, { term, meaning, paperId: R.paper.id, sentence, page: sel.anchor && sel.anchor.page, sourceEventId: current ? current.id : null });
      store.save(); R.assistant.refresh();
      toast(r.created ? `「${term}」已加入生词本，明天开始复习` : `「${term}」已在生词本，补充了这条出处`, { type: 'ok' });
      return;
    }
    const ctxSentence = sentence || term;
    const readerRef = R;
    const paperId = R.paper.id;
    hidePopover();
    editKnowledgeModal(null, () => { if (R && R === readerRef) R.assistant.refresh(); }, {
      kind: 'phrase',
      paperId,
      term,
      meaning,
      sourceQuote: sentence && sentence !== term ? sentence : '',
      sourceEventId: current ? current.id : null,
      contexts: (ctxSentence || sel.anchor?.page)
        ? [{ paperId, sentence: ctxSentence, page: sel.anchor?.page || null, anchor: sel.anchor || null, at: new Date().toISOString() }]
        : [],
    });
  };
  pop.querySelector('[data-explain]').onclick = () => { hidePopover(); R.assistant.runAction('explain', sel); };
}

function editAnnotation({ note = null, selection = null, rect, initialType = 'comment' }) {
  if (R.disposeEdit) return;
  hideToolbar();
  const reader = R;
  let target = note;
  R.disposeEdit = composeNote({
    paperId: R.paper.id, note, selection, rect, initialType,
    save(patch) {
      if (!target) {
        const result = addNote(patch.type, selection, patch.text, patch.color);
        target = result.note;
        return result;
      }
      Object.assign(target, patch);
      const saved = store.save();
      refreshMarks();
      return saved;
    },
    close() {
      reader.disposeEdit = null;
      if (R === reader) clearSelection();
    },
  });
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
  R?.split?.syncNightMode?.(on);
  const nb = $('#nightBtn');
  if (nb) {
    render(nb, icon(on ? 'sun' : 'moon', 14));
    nb.title = on ? '切换为白纸' : 'PDF 夜间反色';
    nb.setAttribute('aria-pressed', String(on));
  }
}

function updateBackButton() {
  const back = $('#backBtn'), prev = R.history.at(-1);
  if (!back) return;
  back.hidden = !prev;
  back.title = prev?.page ? `回到第 ${prev.page} 页` : '返回阅读位置';
  back.setAttribute('aria-label', back.title);
  render(back, prev ? html`↩ <span>${prev.page ? `P.${String(prev.page).padStart(2, '0')}` : '原位'}</span>` : '');
}

function navigatePdf(page, { rect = null, yRatio = 0, recordHistory = false } = {}) {
  const pdf = R.pdf, doc = $('#doc');
  if (!pdf?.pages[page - 1]) { toast('找不到对应页面'); return; }
  if (R.sel) clearSelection();
  if (pdf.current !== page || rect || yRatio || recordHistory) {
    const point = pdf.readingPoint();
    R.history.push({ page: pdf.current, fraction: point?.fraction, scrollLeft: doc.scrollLeft });
    if (R.history.length > 60) R.history.shift();
    updateBackButton();
  }
  if (rect) {
    pdf.showAnchor({ kind: 'pdf', page, rects: [rect] });
    flashRegion(page, rect);
  } else pdf.goTo(page, yRatio);
  updatePager(pdf);
  if (R.filmstripOpen) scheduleVisibleAndNeighborFilmThumbs(pdf.current);
  syncCurrentSectionBadge();
}

function navigateBack() {
  const prev = R.history.pop();
  if (!prev) return;
  updateBackButton();
  if (prev.page) {
    R.pdf.restorePosition(prev.page, prev.fraction);
    $('#doc').scrollLeft = prev.scrollLeft;
    updatePager(R.pdf);
    syncCurrentSectionBadge();
    R.assistant.updateContext();
  } else $('#doc').scrollTop = prev.scrollTop;
  $$('.region-flash').forEach(el => el.remove());
  savePosition();
}

function setPanel(name = '') {
  for (const key of ['outline', 'search']) {
    const panel = $('#' + key + 'Panel');
    const btn = $('#' + key + 'Btn');
    if (panel) panel.hidden = name !== key;
    if (btn) btn.setAttribute('aria-expanded', String(name === key));
  }
  if (name !== 'search') {
    clearTimeout(R.searchTimer);
    R.search = null;
    R.pdf?.setSearchHits([]);
  }
  if (name === 'outline') openOutline();
  if (name === 'search') {
    const input = $('#searchInput');
    input.focus();
    input.select();
    if (!R.search) queueSearch();
  }
  applyLayout();
}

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
  $('#outlineTitle').textContent = reader.outline[0]?.auto ? '智能章节大纲' : '目录大纲';
  if (!reader.outline.length) { items.textContent = '没有书签，也未识别到章节标题。'; return; }
  render(items, reader.outline.map((entry, i) => html`<button data-entry="${i}" style="padding-left:${8 + entry.level * 14}px" class="${reader.pdf.current === entry.page ? 'current' : ''}"><span>${entry.title}</span><small>P.${String(entry.page).padStart(2, '0')}</small></button>`));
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
  const snap = captureReaderTask();
  if (!snap?.pdf) return;
  const pop = $('#popover');
  render(pop, html`<div class="pop-head">正在查找 ${ref.raw}…<button class="icon-btn" data-close aria-label="关闭">×</button></div>`);
  placePopover(rect);
  const close = $('[data-close]', pop);
  close.onclick = hidePopover;
  const pages = await documentPages();
  if (!isReaderTaskAlive(snap) || !close.isConnected) return;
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
        ${!bib ? html`<button class="btn btn-sm" data-ref-pin>⚲ 把第 ${entry.page} 页钉为悬浮卡</button>` : ''}
        ${bib ? html`<button class="btn btn-sm" data-ref-ai>AI 简述这篇引用在本文的作用</button>` : ''}
      </div>` : ''}`);
    placePopover(rect);
    $('[data-close]', pop).onclick = hidePopover;
    if (!entry) return;
    $$('[data-ref]', pop).forEach(b => b.onclick = () => showEntry(entries.find(item => item.num === Number(b.dataset.ref))));
    $('[data-ref-jump]', pop).onclick = () => { hidePopover(); if (isReaderTaskAlive(snap)) navigatePdf(entry.page, entry); };
    const pinBtn = $('[data-ref-pin]', pop);
    if (pinBtn) pinBtn.onclick = async () => {
      hidePopover();
      if (!isReaderTaskAlive(snap)) return;
      const img = await snap.pdf.renderPageImage(entry.page, { maxWidth: 960, quality: 0.8 });
      if (!isReaderTaskAlive(snap)) return;
      pinWholePage({ paper: snap.paper, page: entry.page, imageDataUrl: img || '', sectionLabel: ref.label });
      refreshFilmstrip();
    };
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
    navigatePdf(anchor.page, { rect: anchor.rects?.[0], recordHistory: true });
    for (const rect of anchor.rects?.slice(1) || []) flashRegion(anchor.page, rect);
    return;
  }
  if (anchor.kind === 'text') {
    if (R.view !== 'text') { toast('这条标注是在旧的文本视图里做的，PDF 里无法定位'); return; }
    jumpText(anchor, quote);
  }
}

function flashRegion(page, rect) {
  const pageEl = document.querySelector(`#doc .pdf-page[data-page="${page}"]`);
  if (!pageEl) return;
  const box = document.createElement('div');
  box.className = 'region-box region-flash';
  box.style.left = (rect.x * 100) + '%';
  box.style.top = (rect.y * 100) + '%';
  box.style.width = (rect.w * 100) + '%';
  box.style.height = (rect.h * 100) + '%';
  pageEl.append(box);
  setTimeout(() => box.remove(), 2200);
}

function jumpText(anchor, quote) {
  const loc = resolveTextAnchor(R.text, anchor) || (quote ? locateQuote(R.text, quote) : null);
  if (!loc) { toast('原文片段已变化，请按引用内容查找'); return; }
  const block = $$('#article [data-start]').find(b => Number(b.dataset.start) <= loc.start && Number(b.dataset.end) >= loc.start);
  if (!block) return;
  R.history.push({ scrollTop: $('#doc').scrollTop });
  updateBackButton();
  block.scrollIntoView({ block: 'center', behavior: 'smooth' });
  block.style.transition = 'background .3s';
  block.style.background = 'var(--accent-soft)';
  setTimeout(() => { block.style.background = ''; }, 1200);
}

// ---------- ④ Region Crop-to-PiP (框选钉图) & AI Screenshot Capture ----------
function abortActiveCropGesture(reader = R) {
  if (!reader) return;
  if (reader.cropGestureCtrl) {
    reader.cropGestureCtrl.abort();
    reader.cropGestureCtrl = null;
  }
  if (reader.regionBox) {
    reader.regionBox.remove();
    reader.regionBox = null;
  }
}

export function cancelCropMode() {
  if (!R) return;
  abortActiveCropGesture(R);
  if (R.pipCropMode) setPipCropMode(false);
  if (R.regionMode) setRegionMode(false);
}

function setPipCropMode(on) {
  if (!R) return;
  if (on && (R.view !== 'pdf' || !R.pdf)) { toast('框选钉图仅在 PDF 阅读器中可用'); return; }
  if (on && R.regionMode) setRegionMode(false);
  R.pipCropMode = !!on;
  document.body.classList.toggle('pip-crop-mode', R.pipCropMode);
  const b = $('#pipCropBtn');
  if (b) {
    b.setAttribute('aria-pressed', String(R.pipCropMode));
    b.classList.toggle('active', R.pipCropMode);
  }
  const banner = $('#cropModeBanner');
  if (banner) {
    banner.hidden = !R.pipCropMode;
    $('#cropModeText').textContent = '⚲ 框选钉图模式：在任意 PDF 页面拖拽矩形框住图表、表格或公式，即刻生成画中画悬浮钉卡';
  }
  if (R.pipCropMode) {
    clearSelection();
    hidePopover();
  } else {
    abortActiveCropGesture(R);
  }
}

function setRegionMode(on) {
  if (!R) return;
  if (on && (R.view !== 'pdf' || !R.pdf)) { toast('截图提问只在 PDF 视图里可用'); return; }
  if (on && R.pipCropMode) setPipCropMode(false);
  R.regionMode = !!on;
  document.body.classList.toggle('region-mode', R.regionMode);
  const b = $('#regionBtn');
  if (b) {
    b.setAttribute('aria-pressed', String(R.regionMode));
    b.classList.toggle('active', R.regionMode);
  }
  const banner = $('#cropModeBanner');
  if (banner) {
    banner.hidden = !R.regionMode;
    $('#cropModeText').textContent = '✦ 截图提问模式：在 PDF 上拖框选中图表或公式发送给 AI';
  }
  if (R.regionMode) {
    clearSelection();
    hidePopover();
  } else {
    abortActiveCropGesture(R);
  }
}

function detectNearbyCaption(pageNum, rect) {
  if (!R?.pdf) return '';
  const p = R.pdf.pages[pageNum - 1];
  const lines = R.pdf.pageLines(pageNum);
  if (!p || !lines?.length) return '';
  const topPt = (rect.y - 0.08) * p.height;
  const botPt = (rect.y + rect.h + 0.12) * p.height;
  const re = /\b(Fig(?:ure)?\.?\s*\d+[A-Za-z]?|Table\s+(?:[IVX]+|\d+)|Eq(?:uation)?\.?\s*\(?\d+\)?|Algorithm\s+\d+)/i;
  for (const l of lines) {
    if (l.y >= topPt && l.y <= botPt) {
      const m = re.exec(l.text);
      if (m) return m[1].replace(/\s+/g, ' ').trim();
    }
  }
  return '';
}

function regionPointerDown(e) {
  if (!R || (!R.regionMode && !R.pipCropMode) || e.button !== 0) return;
  const pageEl = e.target.closest('#doc .pdf-page');
  if (!pageEl) return;
  const snap = captureReaderTask();
  if (!snap?.pdf) return;
  const isPip = R.pipCropMode;
  const activePointerId = e.pointerId;
  e.preventDefault();

  abortActiveCropGesture(R);
  const ctrl = new AbortController();
  const { signal } = ctrl;
  R.cropGestureCtrl = ctrl;

  const pr = pageEl.getBoundingClientRect();
  const box = document.createElement('div');
  box.className = 'region-box' + (isPip ? ' pip-crop-box' : '');
  pageEl.append(box);
  R.regionBox = box;

  const start = { x: e.clientX - pr.left, y: e.clientY - pr.top };
  const update = ev => {
    const x = Math.max(0, Math.min(pr.width, ev.clientX - pr.left));
    const y = Math.max(0, Math.min(pr.height, ev.clientY - pr.top));
    const l = Math.min(start.x, x), t = Math.min(start.y, y);
    const w = Math.abs(x - start.x), h = Math.abs(y - start.y);
    box.style.left = l + 'px';
    box.style.top = t + 'px';
    box.style.width = w + 'px';
    box.style.height = h + 'px';
    return { x: l / pr.width, y: t / pr.height, w: w / pr.width, h: h / pr.height, px: { l, t, w, h } };
  };
  update(e);

  let settled = false;
  const cancelGesture = () => {
    if (settled) return;
    settled = true;
    ctrl.abort();
    box.remove();
    if (R === snap.reader) {
      if (R.cropGestureCtrl === ctrl) R.cropGestureCtrl = null;
      if (R.regionBox === box) R.regionBox = null;
      cancelCropMode();
    }
  };
  signal.addEventListener('abort', () => {
    settled = true;
    box.remove();
  });

  document.addEventListener('pointermove', ev => {
    if (settled || !isReaderTaskAlive(snap)) {
      cancelGesture();
      return;
    }
    if (activePointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== activePointerId) return;
    update(ev);
  }, { signal });

  document.addEventListener('pointercancel', cancelGesture, { signal });
  window.addEventListener('blur', cancelGesture, { signal });
  document.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      cancelGesture();
    }
  }, { signal, capture: true });

  document.addEventListener('pointerup', async ev => {
    if (settled || !isReaderTaskAlive(snap)) {
      cancelGesture();
      return;
    }
    if (activePointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== activePointerId) return;
    settled = true;
    const rect = update(ev);
    ctrl.abort();
    if (R === snap.reader && R.cropGestureCtrl === ctrl) R.cropGestureCtrl = null;
    if (rect.px.w < 12 || rect.px.h < 12) {
      box.remove();
      if (R === snap.reader && R.regionBox === box) R.regionBox = null;
      return;
    }
    const pageNum = Number(pageEl.dataset.page);
    if (isPip) {
      setPipCropMode(false);
      await captureRegionToPip(snap, pageNum, rect, box);
    } else {
      setRegionMode(false);
      await attachRegion(snap, pageNum, rect, box);
    }
  }, { signal });
}

async function captureRegionToPip(snap, page, rect, box) {
  if (!isReaderTaskAlive(snap)) {
    box.remove();
    return;
  }
  const normRect = normalizeCropRect(rect);
  let dataUrl = null;
  try {
    await snap.pdf.ensurePageLines(page);
    if (!isReaderTaskAlive(snap)) { box.remove(); return; }
    dataUrl = await snap.pdf.renderRegion(page, normRect || rect, { targetWidth: 960 });
  } catch (err) { console.error(err); }
  box.remove();
  if (R === snap.reader && R.regionBox === box) R.regionBox = null;
  if (!isReaderTaskAlive(snap)) return;
  if (!dataUrl) {
    toast('框选裁切失败，请重试', { type: 'error' });
    return;
  }
  // Compress to compact JPEG/PNG dataURL so localStorage caching stays sleek & fast
  const compactImg = await makeThumb(dataUrl, 760, 0.86) || dataUrl;
  if (!isReaderTaskAlive(snap)) return;
  const caption = detectNearbyCaption(page, normRect || rect);
  pinRegionCrop({
    paper: snap.paper,
    page,
    rect: normRect || { x: rect.x, y: rect.y, w: rect.w, h: rect.h },
    imageDataUrl: compactImg,
    caption,
  });
  drawPinnedCropAnchorsOnPage(page);
  refreshFilmstrip();
  flashRegion(page, normRect || rect);
}

async function attachRegion(snap, page, rect, box) {
  if (!isReaderTaskAlive(snap)) {
    box.remove();
    return;
  }
  let dataUrl = null;
  try { dataUrl = await snap.pdf.renderRegion(page, rect); } catch (err) { console.error(err); }
  box.remove();
  if (R === snap.reader && R.regionBox === box) R.regionBox = null;
  if (!isReaderTaskAlive(snap)) return;
  if (!dataUrl) { toast('截图失败', { type: 'error' }); return; }
  const thumb = await makeThumb(dataUrl, 360);
  if (!isReaderTaskAlive(snap)) return;
  const anchor = { kind: 'pdf', page, quote: '', prefix: '', suffix: '', rects: [{ x: rect.x, y: rect.y, w: rect.w, h: rect.h }], region: true };
  ensureAssistant();
  snap.reader.assistant.attachImage({ dataUrl, thumb, anchor, page, pageText: snap.pdf.pageText(page) });
  flashRegion(page, rect);
}

function makeThumb(dataUrl, maxW, quality = 0.76) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxW / img.width);
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

// ---------- session end ----------
async function endReading() {
  const paper = R.paper;
  const choice = await choiceDialog({
    title: '结束本次阅读',
    message: '这次读到哪一步？会记入阅读会话，并自动流转看板阶段。',
    choices: [
      { id: 'finished', label: '读完了', desc: '论文流转至「已归档沉淀」，接着去写复盘' },
      { id: 'partial', label: '读了一部分', desc: '保持在「精读中」，下次从这里继续' },
      { id: 'parked', label: '先放着', desc: '标为「搁置」，保留在看板中稍后处理' },
    ],
  });
  if (!choice) return;
  const s = store.state;
  endSession(s, paper.id, choice);
  paper.status = choice === 'finished' ? 'read' : choice === 'parked' ? 'parked' : 'reading';
  s.events.push(newEvent({ paperId: paper.id, action: 'session_end', scope: 'paper', response: choice, status: 'done' }));
  savePosition.flush();
  store.save();
  location.hash = choice === 'finished' ? '#/review/' + paper.id : '#/library';
}

function offerOldPosition(pdf, original) {
  const control = document.createElement('button');
  control.type = 'button';
  control.className = 'island-chip-btn';
  control.dataset.oldPoint = '';
  control.textContent = '旧页定位';
  control.title = '旧页只保存了像素距离。恢复原窗口大小后可重新定位。';
  $('#pager').append(control);
  control.onclick = () => {
    if (R?.pdf !== pdf) return;
    if (pdf.zoom !== original.zoom) pdf.setZoom(original.zoom || 'auto');
    const doc = $('#doc');
    const estimated = legacyFraction(original, pdf.pages, original.layout || store.state.layout, {
      width: window.innerWidth, height: window.innerHeight, scrollbar: doc.offsetWidth - doc.clientWidth,
    }, pdf.side);
    pdf.restorePosition(original.page, estimated);
    $('#pageInput').value = original.page;
    toast('已回到旧版第 ' + original.page + ' 页。页内位置按当前窗口估算，可恢复原窗口大小再试。');
    savePosition();
  };
  R.off.push(() => control.remove());
  if (!Number.isFinite(R.paper.readerPos.fraction)) {
    const tip = '若位置偏移，请恢复原窗口大小后点「旧页定位」。';
    const notice = document.querySelector('#toasts .toast-legacy span');
    if (notice && !notice.textContent.includes(tip)) notice.textContent += tip;
    else if (!notice) toast(tip, { type: 'legacy', sticky: true });
  }
}

const savePosition = debounce((leaving = false) => {
  if (!R || R.restoring) return;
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
  } else pos.textScroll = doc.scrollTop;
  touchSession(store.state, R.paper.id);
  store.save();
}, 900);

// ---------- wiring ----------
function wire() {
  const { on, dispose } = listeners();
  R.off.push(dispose);
  on(narrow, 'change', () => applyLayout());
  on(window, 'pagehide', () => {
    R?.assistant?.flushPending?.();
    savePosition.flush(true);
  });
  on(window, 'v4:toggle-reader-sheet', () => {
    // Arc Edge Micro-Dock ⌘\ button toggles Outline sheet or Floating Notes/Review sheet with 0 CLS!
    if (R.view === 'pdf' && R.pdf && $('#outlinePanel').hidden && !R.sheetOpen) {
      setPanel('outline');
    } else if (!$('#outlinePanel').hidden) {
      setPanel();
      toggleAssistant(true);
    } else {
      toggleAssistant(!R.sheetOpen);
    }
  });
  on(document, 'click', e => {
    const rm = $('#readMore');
    if (rm && !e.target.closest('#readMore summary') && !e.target.closest('#readMore .menu')) rm.open = false;
  });
  $('#drawerShade').onclick = () => { setPanel(); toggleAssistant(false); };
  $('#cancelCropModeBtn').onclick = () => cancelCropMode();
  $('#editMeta').onclick = () => { $('#readMore').open = false; $('#rTitle').click(); };
  $('#pinReviewBtn').onclick = () => {
    $('#readMore').open = false;
    pinReviewCard({ paper: R.paper });
  };
  $('#islandCmdBtn').onclick = () => openCommandPalette();

  // Dynamic Island multi-paper quick switcher pills
  $$('[data-switch-paper]', $('#dynamicIsland')).forEach(btn => {
    btn.onclick = () => {
      location.hash = '#/read/' + encodeURIComponent(btn.dataset.switchPaper);
    };
  });

  // Filmstrip toggle, scroll lazy loading & filmstrip card clicks / whole-page pins
  $('#filmstripToggle').onclick = () => toggleFilmstrip();
  on($('#filmstripTrack'), 'scroll', debounce(() => {
    if (R?.filmstripOpen && R?.pdf) scheduleVisibleAndNeighborFilmThumbs(R.pdf.current);
  }, 50), { passive: true });
  $('#filmstripTrack').onclick = async e => {
    const pinBtn = e.target.closest('[data-pin-page]');
    if (pinBtn) {
      e.stopPropagation();
      const pageNum = Number(pinBtn.dataset.pinPage);
      const snap = captureReaderTask();
      if (!snap?.pdf || !Number.isInteger(pageNum)) return;
      const sectionLabel = snap.reader.sectionByPage.get(pageNum) || '';
      const img = await snap.pdf.renderPageImage(pageNum, { maxWidth: 960, quality: 0.82 });
      if (!isReaderTaskAlive(snap)) return;
      pinWholePage({
        paper: snap.paper,
        page: pageNum,
        imageDataUrl: img || '',
        sectionLabel: snap.reader.sectionByPage.get(pageNum) || sectionLabel,
      });
      refreshFilmstrip();
      return;
    }
    const card = e.target.closest('[data-film-page]');
    if (card && R?.pdf) {
      const pageNum = Number(card.dataset.filmPage);
      if (Number.isInteger(pageNum)) navigatePdf(pageNum, { recordHistory: true });
    }
  };
  $('#filmstripTrack').onkeydown = e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target.closest('[data-film-page]');
    if (card && !e.target.closest('[data-pin-page]')) {
      e.preventDefault();
      navigatePdf(Number(card.dataset.filmPage), { recordHistory: true });
    }
  };

  const revTabBtn = $('#openReviewTab');
  if (revTabBtn) revTabBtn.onclick = () => {
    $('#readMore').open = false;
    toggleAssistant(true);
    R.assistant.setTab('review');
  };

  wireSelection(on);
  wireDocument(on);
  wirePanels();
  wireLayout(on);
}

function wireSelection(on) {
  on(document, 'mouseup', onMouseUp);
  on(document, 'selectionchange', onSelectionChange);
  on(document, 'mousedown', e => {
    if (!e.target.closest('#selToolbar') && !e.target.closest('#popover') && !e.target.closest('dialog')) {
      const pop = $('#popover');
      if (pop && !pop.hidden && !pop.querySelector('#composer')) hidePopover();
    }
  });
  on($('#selToolbar'), 'mousedown', e => e.preventDefault());
  render($('#highlightColors'), colorChoices(null, true));
  on($('#selToolbar'), 'click', e => {
    const b = e.target.closest('button');
    if (b) act(b.dataset.act || 'highlight', b.dataset.color);
  });
  on(document, 'keydown', onKey);
}

function wireDocument(on) {
  on($('#doc'), 'scroll', () => {
    savePosition();
    if (!$('#selToolbar').hidden) {
      const sel = readSelection();
      if (sel && sel.bounding.bottom > 0 && sel.bounding.top < innerHeight) showToolbar(sel.bounding);
      else hideToolbar();
    }
  }, { passive: true });
  on($('#doc'), 'click', e => {
    const bar = e.target.closest('[data-tr], [data-src]');
    if (bar) { onTextBarClick(bar); return; }
    const marker = e.target.closest('.pdf-marker');
    if (marker) { e.preventDefault(); markerPopover(marker.dataset.ids.split(','), marker.getBoundingClientRect()); return; }
    const mark = e.target.closest('mark[data-notes]');
    if (mark) {
      const ids = mark.dataset.notes.split(',');
      if (ids.length > 1) markerPopover(ids, mark.getBoundingClientRect());
      else { const n = store.state.notes.find(x => x.id === ids[0]); if (n) noteCard(n, mark.getBoundingClientRect()); }
      return;
    }
    if (R.regionMode || R.pipCropMode || !e.target.closest('.pdf-page') || !window.getSelection()?.isCollapsed) return;
    const hl = document.elementsFromPoint(e.clientX, e.clientY).find(el => el.matches('.pdf-hl'));
    if (hl) { const n = store.state.notes.find(x => x.id === hl.dataset.note); if (n) noteCard(n, hl.getBoundingClientRect()); return; }
    const ref = referenceAtClick(e);
    if (ref) previewReference(ref, { left: e.clientX, top: e.clientY - 6, bottom: e.clientY + 6 });
  });
}

function wirePanels() {
  $('#rTitle').onclick = () => editPaperModal(R.paper.id, p => {
    const t = $('#rTitle');
    if (!t) return;
    t.title = `${p.title} · ${PAPER_STATUS[p.status]}（点击编辑题录）`;
    const span = $('.r-title-text', t);
    if (span) span.textContent = p.title;
  });
  $('#backBtn').onclick = navigateBack;
  $('#outlineBtn').onclick = () => setPanel($('#outlinePanel').hidden ? 'outline' : '');
  $('#searchBtn').onclick = () => {
    $('#readMore').open = false;
    setPanel($('#searchPanel').hidden ? 'search' : '');
  };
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
}

function wireLayout(on) {
  $('#pipCropBtn').onclick = () => setPipCropMode(!R.pipCropMode);
  $('#splitViewBtn').onclick = () => runSplitToggle();
  $('#regionBtn').onclick = () => {
    $('#readMore').open = false;
    setRegionMode(!R.regionMode);
  };
  on($('#doc'), 'pointerdown', regionPointerDown);
  $('#focusBtn').onclick = () => { R.focus = !R.focus; applyLayout(); };
  $('#assistantRail').onclick = () => toggleAssistant(!R.sheetOpen);
  const tb = $('#transBtn');
  if (tb) {
    tb.onclick = () => { $('#readMore').open = false; onTransBtn(); };
    $('#transStop').onclick = () => { if (R.tr.running) R.tr.running.abort(); };
    $('#transMenu').onclick = () => { $('#readMore').open = false; onTransMenu(); };
  }
  $('#endBtn').onclick = () => { $('#readMore').open = false; endReading(); };
  bindPaging(() => R.pdf, savePosition);

  const divider = $('#divider');
  let dragging = false;
  divider.onpointerdown = e => { if (e.button !== 0) return; dragging = true; divider.setPointerCapture(e.pointerId); document.body.classList.add('reader-resizing'); e.preventDefault(); };
  divider.onpointermove = e => { if (!dragging) return; store.state.layout.assistantWidth = Math.round(Math.max(340, Math.min(680, window.innerWidth - e.clientX - 18))); applyLayout(); };
  const stop = () => { if (!dragging) return; dragging = false; document.body.classList.remove('reader-resizing'); store.save(); };
  divider.onpointerup = stop; divider.onpointercancel = stop; divider.onlostpointercapture = stop;
}

function onKey(e) {
  if (!R || R.disposeEdit || $('#modal').open || !$('#cmdPalette').hidden) return;
  // ⌘⇧S / Ctrl+Shift+S -> Toggle Dual-Paper Frameless Split View (unified Promise contract)
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 's') {
    e.preventDefault();
    runSplitToggle();
    return;
  }
  if (!$('#modal').open && R.view === 'pdf' && (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    setPanel('search');
    return;
  }
  if (e.key === 'Escape' && $('#readMore').open) { $('#readMore').open = false; $('#readMore summary').focus(); return; }
  if (e.key === 'Escape' && (R.pipCropMode || R.regionMode)) { e.preventDefault(); cancelCropMode(); return; }
  if (e.key === 'Escape' && (!$('#searchPanel').hidden || !$('#outlinePanel').hidden)) { setPanel(); return; }
  if (e.key === 'Escape' && !$('#popover').hidden) {
    e.preventDefault();
    hidePopover();
    clearSelection();
    return;
  }
  if (e.key === 'Escape' && !$('#selToolbar').hidden) {
    e.preventDefault();
    clearSelection();
    return;
  }
  if (e.key === 'Escape' && R.focus) { R.focus = false; applyLayout(); return; }
  if (e.key === 'Escape' && R.sheetOpen) { toggleAssistant(false); return; }
  if (e.key === 'Escape' && R.filmstripOpen) { toggleFilmstrip(false); return; }
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
  if (e.target.closest('input, textarea, select, [contenteditable]') || $('#modal').open) return;

  const k = e.key.toLowerCase();
  if (k === '/') { e.preventDefault(); ensureAssistant(); R.assistant.focusAsk(R.sel); return; }
  if (k === 'f') { e.preventDefault(); R.focus = !R.focus; applyLayout(); return; }
  if (k === 'g' && R.view === 'pdf') { e.preventDefault(); toggleFilmstrip(); return; }
  if (k === 'p' && !R.sel && R.view === 'pdf') { e.preventDefault(); setPipCropMode(!R.pipCropMode); return; }
  if (k === 'i' && !R.sel) { e.preventDefault(); setRegionMode(!R.regionMode); return; }

  const map = { t: 'translate', e: 'explain', q: 'ask', h: 'highlight', b: 'note', s: 'summarize' };
  if (map[k]) {
    if (!R.sel && k !== 'q') return;
    e.preventDefault();
    act(map[k]);
  }
}
