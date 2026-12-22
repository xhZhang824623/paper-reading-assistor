import { icon } from './icons.js';
import { store } from '../state/store.js';
import { PAPER_STATUS, CATEGORIES } from '../state/schema.js';
import { $, $$, html, render, download, modal, toast } from './dom.js';
import { editPaperModal, deletePaperFlow, statusOptions, setPaperStatus } from './paper-edit.js';
import { importByIdentifierModal, paperSource } from './import.js';
import { paperToBibtex, papersToBibtex } from '../domain/metadata.js';

// Keep the library in this tab, including when a reader is reloaded.
const filters = { q: '', category: '', status: '' };
let scrollTop = 0;
try {
  const saved = JSON.parse(sessionStorage.getItem('paper.library'));
  if (saved) {
    for (const key of Object.keys(filters)) if (typeof saved[key] === 'string') filters[key] = saved[key];
    scrollTop = Number(saved.scrollTop) || 0;
  }
} catch { /* Session storage may be disabled. */ }

function remember() {
  try { sessionStorage.setItem('paper.library', JSON.stringify({ ...filters, scrollTop })); } catch {}
}

function matches(p) {
  const q = filters.q.trim().toLowerCase();
  return (!filters.category || p.category === filters.category)
    && (!filters.status || p.status === filters.status)
    && (!q || [p.title, p.authors, p.year, p.venue, p.doi, p.arxivId, p.abstract, p.tags.join(' ')].join(' ').toLowerCase().includes(q));
}

function resume(p) {
  if (!p) return '';
  const count = store.state.notes.filter(n => n.paperId === p.id).length;
  return html`<a class="resume" href="#/read/${p.id}">
    <span class="resume-copy">
      <span class="resume-label">${icon('bookmark', 16)}上次读到${p.hasPdf ? '第 ' + (p.readerPos?.page || 1) + ' 页' : '这里'}${count ? '　·　' + count + ' 条批注' : ''}</span>
      <strong class="clamp-2">${p.title}</strong>
      <span class="truncate">${[p.authors, p.year].filter(Boolean).join('　·　')}</span>
    </span>
    <span class="btn btn-primary">继续阅读 ${icon('forward', 16)}</span>
  </a>`;
}

function entry(p) {
  const meta = [p.authors, p.year, p.venue].filter(Boolean).join('  ·  ');
  const source = paperSource(p);
  return html`<article class="library-entry" data-id="${p.id}">
    <div class="entry-info">
      <h3><a href="#/read/${p.id}">${p.title}</a></h3>
      <div class="entry-meta">${meta || '作者、年份待补充'} ${source}
        ${p.demo ? html`<span class="badge">教学示例</span>` : ''}
        ${!p.hasPdf && !p.demo ? html`<span class="badge badge-warn">无 PDF</span>` : ''}
        ${p.noAI ? html`<span class="badge">不发 AI</span>` : ''}
      </div>
      ${p.abstract ? html`<details class="entry-summary"><summary>摘要</summary><p>${p.abstract}</p></details>` : ''}
    </div>
    <div class="entry-topic"><span data-topic="${p.category}">${p.category}</span>${p.tags.length ? html`<small>${p.tags.join(' · ')}</small>` : ''}</div>
    <select class="status-select" data-state="${p.status}" data-status="${p.id}" aria-label="阅读状态">${statusOptions(p.status)}</select>
    <div class="entry-actions">
      <button class="btn btn-ghost" data-open="${p.id}">${p.lastOpenedAt ? '续读' : '阅读'}${icon('next', 15)}</button>
      <span class="menu-wrap"><button class="icon-btn" data-menu="${p.id}" aria-label="更多" title="复盘、编辑、导出或删除">${icon('more')}</button></span>
    </div>
  </article>`;
}

let current = null;
let closeMenu;
function refreshList(reset = false) {
  if (!current) return;
  const s = store.state;
  // Stable order while opening papers. Recent activity has its own shortcut.
  const list = s.papers.filter(matches).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  const recent = list.filter(p => p.lastOpenedAt).sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt))[0];
  const view = s.layout.libraryView === 'cards' ? 'cards' : 'list';
  const filtered = Object.values(filters).some(Boolean);
  const count = list.filter(p => !p.demo).length;
  $('[data-export-bib]').disabled = !count;
  $('[data-export-bib]').title = '导出筛选结果中 ' + count + ' 篇论文，不含教学示例';
  $('#libCount').textContent = (filtered ? list.length + ' / ' : '') + s.papers.length + ' 篇';
  $('[data-clear]').hidden = !filtered;
  $$('[data-view]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
  render($('#libResults'), html`${filtered ? '' : resume(recent)}
    ${list.length ? html`<div class="entries ${view}">${list.map(entry)}</div>`
      : html`<div class="empty">${s.papers.length ? '没有匹配的论文，试试其他关键词或清除筛选。' : '拖入 PDF 或用右上角的导入按钮添加第一篇论文。'}</div>`}`);
  if (reset) current.scrollTop = 0;
}

store.subscribe(type => { if (type === 'metadata-enriched') refreshList(); });

export function destroy() {
  if (!current) return;
  scrollTop = current.scrollTop;
  remember();
  closeMenu?.();
  current.onclick = current.onchange = current.onkeydown = null;
  document.removeEventListener('keydown', focusSearch);
  window.removeEventListener('pagehide', onPageHide);
  current = null;
}

function onPageHide() {
  scrollTop = current.scrollTop;
  remember();
}

function focusSearch(e) {
  if (e.key !== '/' || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || $('#modal').open ||
      e.target.closest('input, textarea, select, [contenteditable]')) return;
  e.preventDefault();
  $('#libSearch').focus();
}

export function show(container) {
  current = container;
  render(container, html`<div class="page library">
    <div class="page-head">
      <h1>论文库 <small id="libCount" aria-live="polite"></small></h1>
      <div class="page-actions">
        <button class="btn btn-primary" data-import>${icon('plus')} 导入 PDF</button>
        <details class="menu-wrap" id="libMore">
          <summary class="icon-btn" title="其他导入与导出" aria-label="其他导入与导出">${icon('more')}</summary>
          <div class="menu"><button data-identifier>从 arXiv / DOI 导入</button><button data-export-bib>导出 BibTeX</button></div>
        </details>
      </div>
    </div>
    <div class="lib-toolbar">
      <label class="lib-query">${icon('search')}<input type="search" id="libSearch" placeholder="搜索标题、作者、标签、DOI 或摘要" value="${filters.q}" aria-label="搜索论文"><kbd>/</kbd></label>
      <select id="libCategory" aria-label="分类"><option value="">所有分类</option>${CATEGORIES.map(c => html`<option ${filters.category === c ? 'selected' : ''}>${c}</option>`)}</select>
      <select id="libStatus" aria-label="状态"><option value="">所有状态</option>${Object.entries(PAPER_STATUS).map(([v, l]) => html`<option value="${v}" ${filters.status === v ? 'selected' : ''}>${l}</option>`)}</select>
      <button class="btn btn-ghost" data-clear>清除筛选</button>
      <div class="seg">${[['list', '列表'], ['cards', '卡片']].map(([v, name]) => html`<button data-view="${v}" aria-label="${name}" title="${name}">${icon(v)}</button>`)}</div>
    </div>
    <div id="libResults"></div>
  </div>`);
  refreshList();
  container.scrollTop = scrollTop;
  document.addEventListener('keydown', focusSearch);
  window.addEventListener('pagehide', onPageHide);
  $('#libSearch').oninput = e => { filters.q = e.target.value; refreshList(true); };
  $('#libCategory').onchange = e => { filters.category = e.target.value; refreshList(true); };
  $('#libStatus').onchange = e => { filters.status = e.target.value; refreshList(true); };
  container.onchange = e => {
    const sel = e.target.closest('[data-status]');
    if (sel) { setPaperStatus(sel.dataset.status, sel.value); sel.dataset.state = sel.value; if (filters.status) refreshList(); }
  };
  container.onkeydown = e => { if (e.key === 'Escape') { $('#libMore').open = false; closeMenu?.(); } };
  container.onclick = e => {
    const b = e.target.closest('button');
    if (!e.target.closest('#libMore summary')) $('#libMore').open = false;
    if (!b) return;
    if (b.hasAttribute('data-clear')) {
      filters.q = filters.category = filters.status = '';
      $('#libCategory').value = $('#libStatus').value = $('#libSearch').value = '';
      refreshList(true);
      $('#libSearch').focus();
    }
    if (b.hasAttribute('data-identifier')) importByIdentifierModal(() => refreshList());
    if (b.hasAttribute('data-import')) $('#fileInput').click();
    if (b.hasAttribute('data-export-bib')) download(papersToBibtex(store.state.papers.filter(p => matches(p) && !p.demo)) + '\n', 'papers.bib', 'application/x-bibtex;charset=utf-8');
    if (b.dataset.view) { store.state.layout.libraryView = b.dataset.view; store.save(); refreshList(); }
    if (b.dataset.open) location.hash = '#/read/' + b.dataset.open;
    if (b.dataset.menu) openMenu(b, b.dataset.menu);
  };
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
    if (b.dataset.review) location.hash = '#/review/' + paperId;
    if (b.hasAttribute('data-copy-bib')) await copyBibtex(p);
    if (b.dataset.edit !== undefined) editPaperModal(paperId, () => refreshList());
    if (b.dataset.noai !== undefined) { p.noAI = !p.noAI; store.save(); refreshList(); }
    if (b.dataset.paste !== undefined) location.hash = '#/read/' + paperId + '/paste';
    if (b.dataset.delete !== undefined) { if (await deletePaperFlow(paperId)) refreshList(); }
  };
}
