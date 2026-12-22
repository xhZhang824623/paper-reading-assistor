import { store } from '../state/store.js';
import { $, $$, html, render, download, modal, toast } from './dom.js';
import { editPaperModal, deletePaperFlow, setPaperStatus } from './paper-edit.js';
import { importByIdentifierModal } from './import.js';
import { paperToBibtex, papersToBibtex } from '../domain/metadata.js';
import { libraryPage, resultsView, groups, sorts } from './library-view.js';
import { libraryResults } from './reading-model.js';
import { listeners, facets } from './controls.js';

const defaults = { q: '', category: '', status: '', sort: 'recent', group: 'all' };
const filters = { ...defaults };
let scrollTop = 0, focusId = '', current, closeMenu, events, unsub, results;
let returnOrder = [], displayed = [];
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
} catch { /* The in-memory view remains usable without session storage. */ }

function remember() {
  if (!current) return;
  scrollTop = current.scrollTop;
  returnOrder = scrollTop > 0 && filters.sort === 'recent' ? displayed : [];
  try { sessionStorage.setItem('paper.library', JSON.stringify({ ...filters, scrollTop, focusId, order: returnOrder })); } catch {}
}

function refreshList(reset = false) {
  if (!current) return;
  closeMenu?.();
  const s = store.state;
  const view = s.layout.libraryView === 'cards' ? 'cards' : 'list';
  const { list, total } = libraryResults(s.papers, s.notes, filters);
  // Opening a paper updates lastOpenedAt. Keep the scrolled list in place
  // until the reader chooses another filter or sort.
  if (reset) returnOrder = [];
  if (returnOrder.length) {
    const rank = new Map(returnOrder.map((id, i) => [id, i]));
    list.sort((a, b) => (rank.get(a.paper.id) ?? Infinity) - (rank.get(b.paper.id) ?? Infinity));
  }
  displayed = list.map(row => row.paper.id);
  results = list.map(row => row.paper).filter(p => !p.demo);
  $('[data-export-bib]').disabled = !results.length;
  $('[data-export-bib]').title = '导出筛选结果中 ' + results.length + ' 篇论文，不含教学示例';
  $('#libCount').textContent = (list.length === s.papers.length ? '' : list.length + ' / ') + s.papers.length + ' 篇';
  $('[data-clear]').hidden = Object.keys(defaults).every(k => defaults[k] === filters[k]);
  $$('[data-view]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
  render($('#libGroups'), facets(groups, total, filters.group, '阅读筛选'));
  render($('#libResults'), resultsView(list, view, s.papers.length));
  if (reset) { current.scrollTop = 0; focusId = ''; }
}

function resetFilters() {
  Object.assign(filters, defaults);
  $('#libSearch').value = $('#libCategory').value = $('#libStatus').value = '';
  $('#libSort').value = filters.sort;
  refreshList(true);
  $('#libSearch').focus();
}

function onKey(e) {
  if (e.isComposing || e.ctrlKey || e.altKey || e.metaKey || $('#modal').open) return;
  const search = $('#libSearch');
  if (!search) return;
  const inQuery = e.target === search;
  if (e.key === 'Escape') {
    if (inQuery) { e.preventDefault(); resetFilters(); }
    else { if ($('#libMore')) $('#libMore').open = false; closeMenu?.(); }
    return;
  }
  if (e.target.closest('select, textarea, [contenteditable]')) return;
  if (e.key === '/' && !inQuery) { e.preventDefault(); search.focus(); search.select(); return; }
  const links = $$('.entry-info h3 a', current);
  if (inQuery && e.key === 'Enter') { links[0]?.click(); return; }
  if (!inQuery && !links.includes(e.target)) return;
  if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
  e.preventDefault();
  const i = links.indexOf(e.target) + (e.key === 'ArrowUp' ? -1 : 1);
  (i < 0 ? search : links[i])?.focus();
}

function onChange(e) {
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
  const item = e.target.closest('[data-id]');
  if (item) focusId = item.dataset.id;
  const b = e.target.closest('button');
  if (!b) return;
  const d = b.dataset;
  if ('clear' in d || 'reset' in d) resetFilters();
  if ('identifier' in d) importByIdentifierModal(() => { if (current) refreshList(); });
  if ('import' in d) $('#fileInput').click();
  if ('exportBib' in d) download(papersToBibtex(results) + '\n', 'papers.bib', 'application/x-bibtex;charset=utf-8');
  if (d.editRow) editPaperModal(d.editRow, () => { if (current) refreshList(); });
  if (d.view) { store.state.layout.libraryView = d.view; store.save(); refreshList(); }
  if (d.facet) {
    filters.group = d.facet;
    refreshList(true);
    $('#libGroups [aria-pressed=true]')?.focus({ preventScroll: true });
  }
  if (d.open) location.hash = '#/read/' + encodeURIComponent(d.open);
  if (d.menu) openMenu(b, d.menu);
}

export function show(container) {
  destroy();
  current = container;
  const mountContainer = container;
  events = listeners();
  unsub = store.subscribe(type => {
    if (type === 'metadata-enriched' && current === mountContainer) refreshList();
  });
  render(container, libraryPage(filters));
  refreshList();
  container.scrollTop = scrollTop;
  if (focusId) $$('.library-entry').find(el => el.dataset.id === focusId)?.querySelector('h3 a')?.focus({ preventScroll: true });
  events.on($('#libSearch'), 'input', e => { filters.q = e.target.value; refreshList(true); });
  events.on(container, 'change', onChange);
  events.on(container, 'click', onClick);
  events.on(document, 'keydown', onKey);
  events.on(window, 'pagehide', remember);
}

export function destroy() {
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
  render(menu, html`<button data-review="${paperId}">阅读复盘</button><button data-edit>编辑信息与标签</button><button data-copy-bib>复制 BibTeX</button><button data-noai>${p.noAI ? '允许发送给 AI' : '不发送给 AI'}</button><button data-paste>粘贴文本片段…</button><button class="danger" data-delete>删除${p.demo ? '示例' : ''}</button>`);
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
    if (b.dataset.review) location.hash = '#/review/' + encodeURIComponent(paperId);
    if (b.hasAttribute('data-copy-bib')) await copyBibtex(p);
    if (b.dataset.edit !== undefined) editPaperModal(paperId, () => { if (current) refreshList(); });
    if (b.dataset.noai !== undefined) { p.noAI = !p.noAI; store.save(); if (current) refreshList(); }
    if (b.dataset.paste !== undefined) location.hash = '#/read/' + encodeURIComponent(paperId) + '/paste';
    if (b.dataset.delete !== undefined) { await deletePaperFlow(paperId); if (current) refreshList(); }
  };
}
