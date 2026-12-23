// ⑤ 阅读流阶段看板墙控制器：跨泳道真实拖拽流转（实时同步 IndexedDB v4）、Space 空格键速览抽屉（含防丢稿复盘编辑）、键盘无障碍导航。

import { store, paperById, reviewFor } from '../state/store.js';
import { $, $$, html, render, download, modal, toast, debounce, fmtDateTime } from './dom.js';
import { editPaperModal, deletePaperFlow, setPaperStatus, statusOptions } from './paper-edit.js';
import { importByIdentifierModal } from './import.js';
import { paperToBibtex, papersToBibtex } from '../domain/metadata.js';
import { libraryPage, resultsView, groups, sorts } from './library-view.js';
import { libraryResults, paperJumpHref } from './reading-model.js';
import { listeners, facets } from './controls.js';
import { CATEGORIES } from '../state/schema.js';
import { icon } from './icons.js';
import {
  readV4Prefs,
  writeV4Prefs,
  statusForStageDrop,
  stageOfStatus,
} from './v4-state.js';
import { openCommandPalette } from './command-palette.js';
import { pinReviewCard } from './pip-cards.js';
import {
  QUOTA_WARNING,
  stageReviewDraftField,
  markReviewDraftInFlight,
  acknowledgeReviewDraft,
  clearUnprotectedReviewDraft,
  createImmediateSingleFlightCommitter,
  registerReviewEditorFlusher,
} from './review-draft.js';

const defaults = { q: '', category: '', status: '', sort: 'recent', group: 'all' };
const filters = { ...defaults };
let scrollTop = 0, focusId = '', inspectorId = '', current, closeMenu, events, unsub, results;
let returnOrder = [], displayed = [];
let draggedPaperId = '';
let inspectorFlush = null;
let inspectorDispose = null;

try {
  const saved = JSON.parse(sessionStorage.getItem('paper.library'));
  if (saved) {
    for (const k of Object.keys(defaults)) if (typeof saved[k] === 'string') filters[k] = saved[k];
    if (!Object.hasOwn(sorts, filters.sort)) filters.sort = defaults.sort;
    if (!Object.hasOwn(groups, filters.group)) filters.group = defaults.group;
    scrollTop = Number(saved.scrollTop) || 0;
    if (Array.isArray(saved.order)) returnOrder = saved.order;
    focusId = saved.focusId || '';
  }
} catch { /* usable without sessionStorage */ }

function remember() {
  if (!current) return;
  scrollTop = current.scrollTop;
  returnOrder = scrollTop > 0 && filters.sort === 'recent' ? displayed : [];
  try {
    sessionStorage.setItem('paper.library', JSON.stringify({ ...filters, scrollTop, focusId, order: returnOrder }));
  } catch {}
}

function boardMode() {
  return readV4Prefs().boardMode;
}

function flushInspectorDraft(dispose = false) {
  if (inspectorFlush) {
    try { inspectorFlush(); } catch {}
  }
  if (dispose) {
    inspectorFlush = null;
    if (inspectorDispose) {
      try { inspectorDispose(); } catch {}
      inspectorDispose = null;
    }
  }
}

function refreshList(reset = false) {
  if (!current) return;
  closeMenu?.();
  const s = store.state;
  const mode = boardMode();
  const { list, total } = libraryResults(s.papers, s.notes, filters);
  if (reset) returnOrder = [];
  if (returnOrder.length) {
    const rank = new Map(returnOrder.map((id, i) => [id, i]));
    list.sort((a, b) => (rank.get(a.paper.id) ?? Infinity) - (rank.get(b.paper.id) ?? Infinity));
  }
  displayed = list.map(row => row.paper.id);
  if (focusId && !displayed.includes(focusId)) focusId = displayed[0] || '';
  results = list.map(row => row.paper).filter(p => !p.demo);

  const exportBtn = $('[data-export-bib]', current);
  if (exportBtn) {
    exportBtn.disabled = !results.length;
    exportBtn.title = '导出筛选结果中 ' + results.length + ' 篇论文，不含教学示例';
  }
  const cnt = $('#libCount', current);
  if (cnt) cnt.textContent = (list.length === s.papers.length ? '' : list.length + ' / ') + s.papers.length + ' 篇';
  const clr = $('[data-clear]', current);
  if (clr) clr.hidden = Object.keys(defaults).every(k => defaults[k] === filters[k]);

  $$('[data-board-mode]', current).forEach(b => b.setAttribute('aria-pressed', String(b.dataset.boardMode === mode)));
  render($('#libGroups', current), facets(groups, total, filters.group, '阅读筛选'));
  render($('#libResults', current), resultsView(list, mode, s.papers.length > 0, focusId));
  if (inspectorId) {
    if (s.papers.some(p => p.id === inspectorId)) renderQuickInspector(inspectorId);
    else closeQuickInspector();
  }
  if (reset) { current.scrollTop = 0; }
}

function resetFilters() {
  Object.assign(filters, defaults);
  $('#libSearch').value = $('#libCategory').value = $('#libStatus').value = '';
  $('#libSort').value = filters.sort;
  refreshList(true);
  $('#libSearch').focus();
}

function selectCard(id, focusDom = false) {
  focusId = id || '';
  if (!current) return;
  $$('.library-entry', current).forEach(el => {
    el.classList.toggle('is-selected', el.dataset.id === focusId);
  });
  if (focusDom && focusId) {
    const card = $(`.library-entry[data-id="${CSS.escape(focusId)}"]`, current);
    (card?.querySelector('h3 a') || card)?.focus({ preventScroll: false });
  }
}

function movePaperToStage(paperId, targetStage) {
  const p = paperById(paperId);
  if (!p) return false;
  const rev = store.state.reviews?.[paperId]?.human;
  const hasRev = !!(rev && (rev.summary || rev.takeaways || rev.gaps));
  const nextStatus = statusForStageDrop(targetStage, p.status, hasRev);
  if (p.status === nextStatus && stageOfStatus(p.status) === targetStage) return false;
  setPaperStatus(paperId, nextStatus);
  returnOrder = [];
  focusId = paperId;
  refreshList(false);
  const stageLabels = { inbox: '待初筛', reading: '精读中', synthesized: '已归档沉淀' };
  toast(`已流转至「${stageLabels[targetStage] || targetStage}」`, { type: 'ok' });
  return true;
}

// ---------- Space-Key Quick Inspector Drawer (速览抽屉) ----------
function toggleQuickInspector(paperId) {
  if (!paperId) return;
  if (inspectorId === paperId && !$('#quickInspector', current)?.hidden) {
    closeQuickInspector();
  } else {
    renderQuickInspector(paperId);
  }
}

function closeQuickInspector() {
  flushInspectorDraft(true);
  inspectorId = '';
  const sheet = $('#quickInspector', current);
  if (sheet) {
    sheet.hidden = true;
    sheet.innerHTML = '';
  }
}

function renderQuickInspector(paperId) {
  const sheet = $('#quickInspector', current);
  const p = paperById(paperId);
  if (!sheet || !p) return;
  flushInspectorDraft(true);
  inspectorId = paperId;
  focusId = paperId;
  selectCard(paperId, false);
  sheet.hidden = false;

  const rev = reviewFor(p.id);
  const notes = (store.state.notes || []).filter(n => n.paperId === p.id);
  const openQuestions = notes.filter(n => n.type === 'question' && !n.resolved);
  const recentHighlights = notes.filter(n => n.type !== 'question').slice(-4).reverse();

  render(sheet, html`<div class="qi-inner" data-inspector-paper="${p.id}">
    <header class="qi-head">
      <div class="qi-eyebrow">
        <span class="badge badge-accent">QUICK INSPECTOR · 空格速览</span>
        ${p.hasPdf ? html`<span class="page-pill">当前 P.${p.readerPos?.page || 1}</span>` : ''}
      </div>
      <button type="button" class="icon-btn" data-qi-close title="关闭速览 (Esc / Space)" aria-label="关闭速览">×</button>
    </header>

    <div class="qi-body">
      <div class="qi-meta-block">
        <label class="qi-field">
          <span>文献标题</span>
          <input type="text" data-qi-meta="title" value="${p.title}">
        </label>
        <div class="qi-grid-2">
          <label class="qi-field">
            <span>作者</span>
            <input type="text" data-qi-meta="authors" value="${p.authors || ''}" placeholder="如 Chen et al.">
          </label>
          <label class="qi-field">
            <span>发表处与年份</span>
            <div class="row" style="gap:6px">
              <input type="text" data-qi-meta="venue" value="${p.venue || ''}" placeholder="期刊/会议" style="flex:1">
              <input type="text" data-qi-meta="year" value="${p.year || ''}" placeholder="年份" style="width:68px">
            </div>
          </label>
        </div>
        <div class="qi-grid-2">
          <label class="qi-field">
            <span>专题分类</span>
            <select data-qi-meta="category">${CATEGORIES.map(c => html`<option value="${c}" ${p.category === c ? 'selected' : ''}>${c}</option>`)}</select>
          </label>
          <label class="qi-field">
            <span>阅读流阶段状态</span>
            <select data-qi-status>${statusOptions(p.status)}</select>
          </label>
        </div>
      </div>

      <div class="qi-review-block">
        <div class="row-between">
          <strong>精读复盘摘要</strong>
          <span class="small muted" id="qiAutosaveHint">${rev.draftAt ? '已自动保存 · ' + fmtDateTime(rev.draftAt) : '输入即自动保存'}</span>
        </div>
        <label class="qi-field">
          <span>核心问题与方法机制</span>
          <textarea rows="3" data-qi-rev="summary" placeholder="核心问题、提出方法与关键实验结论…">${rev.human.summary || ''}</textarea>
        </label>
        <label class="qi-field">
          <span>研究收获与可借鉴点</span>
          <textarea rows="2" data-qi-rev="takeaways" placeholder="与我课题的关联或启发…">${rev.human.takeaways || ''}</textarea>
        </label>
        <label class="qi-field">
          <span>局限与待解空白</span>
          <textarea rows="2" data-qi-rev="gaps" placeholder="尚未解决的边界或待查推导…">${rev.human.gaps || ''}</textarea>
        </label>
      </div>

      <div class="qi-evidence-block">
        <strong>待解疑问与原文高亮 (${notes.length})</strong>
        ${openQuestions.length ? html`<div class="qi-note-list">
          ${openQuestions.map(q => html`<a class="qi-note-item is-q" href="${paperJumpHref(p.id, { noteId: q.id })}">
            <span class="badge badge-warn">? 疑问 · P.${q.anchor?.page || 1}</span>
            <p>${q.text || q.quote}</p>
          </a>`)}
        </div>` : ''}
        ${recentHighlights.length ? html`<div class="qi-note-list">
          ${recentHighlights.map(n => html`<a class="qi-note-item" href="${paperJumpHref(p.id, { noteId: n.id })}">
            <span class="page-pill">P.${n.anchor?.page || 1}</span>
            <p class="clamp-2">${n.text || n.quote}</p>
          </a>`)}
        </div>` : (!openQuestions.length ? html`<p class="small muted">尚无原文批注，按 Enter 进入沉浸阅读器划词标注。</p>` : '')}
      </div>
    </div>

    <footer class="qi-foot">
      <button type="button" class="btn btn-primary btn-sm" data-inspector-read="${p.id}">↵ 进入沉浸阅读</button>
      <button type="button" class="btn btn-sm" data-inspector-pin="${p.id}">⚲ 钉为悬浮复盘卡</button>
      <button type="button" class="btn btn-sm btn-ghost" data-inspector-edit="${p.id}">完整题录…</button>
    </footer>
  </div>`);

  $('[data-qi-close]', sheet).onclick = closeQuickInspector;
  $('[data-inspector-read]', sheet).onclick = () => {
    flushInspectorDraft();
    location.hash = '#/read/' + encodeURIComponent(p.id);
  };
  $('[data-inspector-pin]', sheet).onclick = () => {
    flushInspectorDraft();
    pinReviewCard({ paper: p });
    location.hash = '#/read/' + encodeURIComponent(p.id);
  };
  $('[data-inspector-edit]', sheet).onclick = () => {
    editPaperModal(p.id, () => { if (current) refreshList(); });
  };
  $('[data-qi-status]', sheet).onchange = e => {
    setPaperStatus(p.id, e.target.value);
    refreshList();
  };

  $$('[data-qi-meta]', sheet).forEach(inp => {
    inp.onchange = () => {
      const k = inp.dataset.qiMeta;
      const val = inp.value.trim();
      if (k === 'title' && !val) { inp.value = p.title; return; }
      p[k] = val;
      store.save();
      refreshList();
    };
  });

  // Wire review fields with review-draft.js fast-reload durability
  const revNodes = $$('[data-qi-rev]', sheet);
  const inputs = Object.fromEntries(revNodes.map(n => [n.dataset.qiRev, n]));
  const shown = Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.value]));
  const committed = { ...shown };
  const dirty = new Set();
  const hint = $('#qiAutosaveHint', sheet);
  let seq = 0;
  let latestUnprotectedToken = 0;

  const commitNow = () => {
    const before = {};
    const savedFields = {};
    const cur = reviewFor(p.id);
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
        return Promise.resolve(store._idbWritePromise).then(() => clearUnprotectedReviewDraft(p.id, snap));
      }
      return null;
    }
    const at = cur.draftAt = new Date().toISOString();
    const mySeq = ++seq;
    const tokenSnap = latestUnprotectedToken;
    markReviewDraftInFlight(p.id, savedFields);
    const res = store.save({ paperId: p.id, before });
    if (res.ok && res.durable) {
      return res.durable.then(() => {
        Object.assign(committed, savedFields);
        acknowledgeReviewDraft(p.id, savedFields, tokenSnap);
        if (mySeq === seq && hint?.isConnected) hint.textContent = '已保存 · ' + fmtDateTime(at);
      }).catch(() => {});
    }
    return null;
  };

  const autosave = debounce(() => { commitNow(); }, 550);
  const immediateSave = createImmediateSingleFlightCommitter(commitNow);

  inspectorFlush = () => {
    autosave.cancel();
    immediateSave.flushSync();
  };
  const unregisterGlobal = registerReviewEditorFlusher(inspectorFlush);
  inspectorDispose = () => {
    autosave.cancel();
    unregisterGlobal();
    immediateSave.dispose();
  };

  for (const [key, node] of Object.entries(inputs)) {
    node.oninput = () => {
      seq++;
      dirty.add(key);
      const validIds = new Set(store.state.papers.map(x => x.id));
      const draftRes = stageReviewDraftField(p.id, key, node.value, committed[key], { validPaperIds: validIds });
      if (!draftRes.saved) {
        latestUnprotectedToken = Math.max(latestUnprotectedToken, draftRes.unprotectedToken || 0);
        if (hint) hint.textContent = QUOTA_WARNING;
        autosave.cancel();
        immediateSave.triggerImmediate();
      } else {
        if (hint) hint.textContent = '保存中…';
        autosave();
      }
    };
  }
}

// ---------- Keyboard & Drag-and-Drop Handlers ----------
function onKey(e) {
  if (e.isComposing || e.ctrlKey || e.altKey || e.metaKey || $('#modal').open || !$('#cmdPalette').hidden) return;
  const search = $('#libSearch');
  if (!search) return;
  const inQuery = e.target === search;
  const inEditable = !!e.target.closest('input, select, textarea, [contenteditable]');

  if (e.key === 'Escape') {
    if (inspectorId) {
      e.preventDefault();
      closeQuickInspector();
      return;
    }
    if (inQuery) {
      e.preventDefault();
      resetFilters();
    } else {
      if ($('#libMore')) $('#libMore').open = false;
      closeMenu?.();
    }
    return;
  }

  if (inEditable && !inQuery) return;
  if (e.key === '/' && !inQuery) {
    e.preventDefault();
    search.focus();
    search.select();
    return;
  }

  // Space key toggles Quick Inspector for the selected or focused card!
  if (e.key === ' ' && !inQuery && !e.target.closest('button')) {
    const cardEl = e.target.closest?.('.library-entry');
    const targetId = cardEl?.dataset.id || focusId || displayed[0];
    if (targetId) {
      e.preventDefault();
      toggleQuickInspector(targetId);
      return;
    }
  }

  const links = $$('.entry-info h3 a', current);
  if (inQuery && e.key === 'Enter') {
    links[0]?.click();
    return;
  }
  if (!inQuery && e.key === 'Enter' && e.target.classList?.contains('library-entry') && e.target.dataset.id) {
    e.preventDefault();
    location.hash = '#/read/' + encodeURIComponent(e.target.dataset.id);
    return;
  }

  if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
  const activeCard = e.target.closest?.('.library-entry');
  if (!inQuery && !links.includes(e.target) && !activeCard) return;
  e.preventDefault();
  const curIdx = links.includes(e.target)
    ? links.indexOf(e.target)
    : activeCard
      ? links.findIndex(a => a.closest('.library-entry') === activeCard)
      : -1;
  const nextIdx = curIdx + (e.key === 'ArrowUp' ? -1 : 1);
  if (nextIdx < 0) {
    search.focus();
  } else if (links[nextIdx]) {
    const nextCard = links[nextIdx].closest('.library-entry');
    if (nextCard) selectCard(nextCard.dataset.id, false);
    links[nextIdx].focus();
  }
}

function onChange(e) {
  if (e.target.closest('#quickInspector')) return;
  const key = { libStatus: 'status', libCategory: 'category', libSort: 'sort' }[e.target.id];
  if (key) { filters[key] = e.target.value; refreshList(true); }
  if (e.target.dataset.status) {
    setPaperStatus(e.target.dataset.status, e.target.value);
    e.target.dataset.state = e.target.value;
    refreshList();
  }
}

function onClick(e) {
  if (!e.target.closest('#libMore summary') && $('#libMore')) $('#libMore').open = false;
  if (e.target.closest('#quickInspector')) return;

  const item = e.target.closest('.library-entry[data-id]');
  if (item) {
    selectCard(item.dataset.id, false);
  }

  const b = e.target.closest('button');
  if (!b) return;
  const d = b.dataset;
  if ('openCmd' in d) { openCommandPalette(); return; }
  if (d.boardMode) {
    writeV4Prefs({ boardMode: d.boardMode });
    refreshList(false);
    return;
  }
  if (d.hopStage && d.hopId) {
    movePaperToStage(d.hopId, d.hopStage);
    return;
  }
  if (d.inspect) {
    toggleQuickInspector(d.inspect);
    return;
  }
  if ('clear' in d || 'reset' in d) resetFilters();
  if ('identifier' in d) importByIdentifierModal(() => { if (current) refreshList(); });
  if ('import' in d) $('#fileInput').click();
  if ('exportBib' in d) download(papersToBibtex(results) + '\n', 'papers.bib', 'application/x-bibtex;charset=utf-8');
  if (d.editRow) editPaperModal(d.editRow, () => { if (current) refreshList(); });
  if (d.facet) {
    filters.group = d.facet;
    refreshList(true);
    $('#libGroups [aria-pressed=true]')?.focus({ preventScroll: true });
  }
  if (d.open) location.hash = '#/read/' + encodeURIComponent(d.open);
  if (d.menu) openMenu(b, d.menu);
}

function wireKanbanDragAndDrop(container, ev) {
  ev.on(container, 'dragstart', e => {
    const card = e.target.closest('.kanban-card[data-id]');
    if (!card) return;
    draggedPaperId = card.dataset.id;
    card.classList.add('is-dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', draggedPaperId); } catch {}
    }
  });

  ev.on(container, 'dragend', e => {
    const card = e.target.closest('.kanban-card');
    card?.classList.remove('is-dragging');
    $$('.kanban-lane.is-drop-target', container).forEach(l => l.classList.remove('is-drop-target'));
    draggedPaperId = '';
  });

  ev.on(container, 'dragover', e => {
    const lane = e.target.closest('.kanban-lane[data-stage]');
    if (!lane) return;
    // Do not intercept external OS PDF file drops
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    $$('.kanban-lane', container).forEach(l => l.classList.toggle('is-drop-target', l === lane));
  });

  ev.on(container, 'dragleave', e => {
    const lane = e.target.closest('.kanban-lane[data-stage]');
    if (lane && !lane.contains(e.relatedTarget)) {
      lane.classList.remove('is-drop-target');
    }
  });

  ev.on(container, 'drop', e => {
    const lane = e.target.closest('.kanban-lane[data-stage]');
    if (!lane) return;
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    lane.classList.remove('is-drop-target');
    const id = draggedPaperId || (e.dataTransfer ? e.dataTransfer.getData('text/plain') : '');
    draggedPaperId = '';
    if (id && lane.dataset.stage) {
      movePaperToStage(id, lane.dataset.stage);
    }
  });
}

export function show(container) {
  destroy();
  current = container;
  const mountContainer = container;
  events = listeners();
  unsub = store.subscribe(type => {
    if (current !== mountContainer) return;
    if (type === 'metadata-enriched' || (type === 'sync' && !inspectorId && !current.contains(document.activeElement))) {
      refreshList();
    }
  });
  render(container, libraryPage(filters, boardMode()));
  refreshList();
  container.scrollTop = scrollTop;
  if (focusId) {
    $$('.library-entry', container).find(el => el.dataset.id === focusId)?.querySelector('h3 a')?.focus({ preventScroll: true });
  }
  events.on($('#libSearch'), 'input', e => { filters.q = e.target.value; refreshList(true); });
  events.on(container, 'change', onChange);
  events.on(container, 'click', onClick);
  events.on(document, 'keydown', onKey);
  events.on(window, 'pagehide', () => { flushInspectorDraft(); remember(); });
  events.on(window, 'v4:board-mode', () => { if (current === mountContainer) refreshList(false); });
  wireKanbanDragAndDrop(container, events);
}

export function destroy() {
  flushInspectorDraft(true);
  inspectorId = '';
  if (unsub) { unsub(); unsub = null; }
  if (!current) return;
  remember();
  closeMenu?.();
  events?.dispose();
  events = null;
  current = results = null;
}

async function copyBibtex(p) {
  const bib = paperToBibtex(p);
  try {
    await navigator.clipboard.writeText(bib);
    toast('已复制 BibTeX', { type: 'ok' });
  } catch {
    const dlg = modal({
      title: '复制 BibTeX',
      body: html`<p class="modal-text">浏览器未允许写入剪贴板，请手动复制。</p>
        <textarea aria-label="BibTeX" rows="10" readonly>${bib}</textarea>`,
    });
    $('textarea', dlg).select();
  }
}

function openMenu(anchor, paperId) {
  closeMenu?.();
  const p = store.state.papers.find(x => x.id === paperId);
  if (!p) return;
  const menu = document.createElement('div');
  menu.className = 'menu';
  render(menu, html`
    <button type="button" data-quick-inspect="${paperId}">空格速览与快速复盘</button>
    <button type="button" data-review="${paperId}">全屏阅读复盘页</button>
    <button type="button" data-edit>编辑题录信息与标签</button>
    <button type="button" data-copy-bib>复制 BibTeX</button>
    <button type="button" data-noai>${p.noAI ? '允许发送给 AI' : '不发送给 AI'}</button>
    <button type="button" data-paste>粘贴文本片段…</button>
    <button type="button" class="danger" data-delete>删除${p.demo ? '示例' : ''}</button>`);
  anchor.parentElement.append(menu);
  menu.style.right = '0';
  if (anchor.getBoundingClientRect().bottom + menu.offsetHeight > innerHeight) menu.style.bottom = '36px';
  else menu.style.top = '36px';
  const close = closeMenu = () => { closeMenu = null; menu.remove(); document.removeEventListener('click', onDoc, true); };
  const onDoc = e => { if (!menu.contains(e.target)) close(); };
  document.addEventListener('click', onDoc, true);
  $('button', menu).focus({ preventScroll: true });
  menu.onclick = async e => {
    const b = e.target.closest('button');
    if (!b) return;
    close();
    if (b.dataset.quickInspect) toggleQuickInspector(paperId);
    if (b.dataset.review) location.hash = '#/review/' + encodeURIComponent(paperId);
    if (b.hasAttribute('data-copy-bib')) await copyBibtex(p);
    if (b.dataset.edit !== undefined) editPaperModal(paperId, () => { if (current) refreshList(); });
    if (b.dataset.noai !== undefined) { p.noAI = !p.noAI; store.save(); if (current) refreshList(); }
    if (b.dataset.paste !== undefined) location.hash = '#/read/' + encodeURIComponent(paperId) + '/paste';
    if (b.dataset.delete !== undefined) { await deletePaperFlow(paperId); if (current) refreshList(); }
  };
}
