import { html } from './dom.js';
import { icon } from './icons.js';
import { queryInput, selectInput, mobileNavButton, sidebarExpandButton } from './controls.js';
import { PAPER_STATUS, CATEGORIES } from '../state/schema.js';
import { statusOptions } from './paper-edit.js';
import { paperSource } from './import.js';
import { isRawIdentifierTitle } from './reading-model.js';

export const groups = { all: '全部', reading: '阅读中', marked: '有批注', questions: '待解疑问' };
export const sorts = { recent: '最近阅读', added: '最近导入', marked: '批注最多', title: '按标题', year: '出版年份' };

export function libraryPage(filters) {
  return html`<section class="page library">
    <header class="library-heading">
      <div class="page-title-group">
        ${mobileNavButton()}
        ${sidebarExpandButton()}
        <h1>论文库 <small id="libCount" class="tabular" aria-live="polite"></small></h1>
      </div>
      ${queryInput('libSearch', '搜索标题、作者、标签、DOI 或摘要', filters.q, '/')}
      <div class="library-cta">
        <button class="btn btn-primary" data-import>${icon('plus', 15)} 导入 PDF</button>
        <details class="menu-wrap" id="libMore">
          <summary class="icon-btn" title="更多导入与备份操作" aria-label="其他导入与导出">${icon('more', 17)}</summary>
          <div class="menu">
            <button data-identifier>从 arXiv / DOI 导入</button>
            <button data-export-bib>导出筛选结果 BibTeX</button>
            <a href="#/settings">存储与备份恢复…</a>
          </div>
        </details>
      </div>
    </header>
    <div class="library-tools">
      <div id="libGroups"></div>
      <div class="library-filters">
        <button class="btn btn-ghost btn-sm" data-clear hidden>重置筛选</button>
        ${selectInput('libCategory', '分类', { '': '全部分类', ...Object.fromEntries(CATEGORIES.map(c => [c, c])) }, filters.category)}
        ${selectInput('libStatus', '状态', { '': '全部状态', ...PAPER_STATUS }, filters.status)}
        ${selectInput('libSort', '排序', sorts, filters.sort)}
        <div class="seg view-seg">${[['list', '列表'], ['cards', '卡片']].map(([v, name]) => html`<button data-view="${v}" title="${name}视图" aria-label="${name}">${icon(v, 15)}</button>`)}</div>
      </div>
    </div>
    <div id="libResults"></div>
  </section>`;
}

function entry({ paper: p, count, resume }) {
  const rawTitle = isRawIdentifierTitle(p.title, p.fileName);
  const meta = [p.authors, p.year, p.venue].filter(Boolean).join(' · ');
  const curPage = p.hasPdf && p.lastOpenedAt ? (p.readerPos?.page || 1) : null;
  const srcLink = paperSource(p);
  const hasTopic = p.category && p.category !== '未分类';

  const visibleTags = (p.tags || []).filter(t => !(p.demo && t === '示例')).slice(0, 4);

  return html`<article class="library-entry ${resume ? 'latest' : ''}" data-id="${p.id}">
    <div class="entry-info">
      <h3 class="${rawTitle ? 'is-raw-title' : ''}">
        <a class="${resume ? 'resume' : ''}" href="#/read/${encodeURIComponent(p.id)}">${p.title}</a>
      </h3>
      <div class="entry-meta">
        ${meta ? html`<span class="meta-authors">${meta}</span>` : (!p.demo ? html`<button type="button" class="meta-fill-btn" data-edit-row="${p.id}" title="补充标题、作者、年份或通过 DOI/arXiv 自动补全">${icon('pen', 11)} 补充题录</button>` : '')}
        ${hasTopic ? html`<span class="meta-cat">${p.category}</span>` : ''}
        ${visibleTags.map(t => html`<span class="tag">${t}</span>`)}
        ${srcLink ? html`<span class="meta-src">${srcLink}</span>` : ''}
        ${p.demo ? html`<span class="badge">示例</span>` : ''}
        ${!p.hasPdf && !p.demo ? html`<span class="badge badge-warn">无 PDF</span>` : ''}
        ${p.noAI ? html`<span class="badge">私密</span>` : ''}
      </div>
      ${p.abstract ? html`<details class="entry-summary"><summary>查看摘要</summary><p>${p.abstract}</p></details>` : ''}
    </div>
    <div class="entry-progress">
      <select class="status-select" data-state="${p.status}" data-status="${p.id}" aria-label="阅读状态">${statusOptions(p.status)}</select>
      ${curPage ? html`<span class="page-pill" title="上次读到第 ${curPage} 页">P.${curPage}</span>` : ''}
    </div>
    <div class="entry-notes">
      ${count.total ? html`<a class="note-chip tabular" href="#/read/${encodeURIComponent(p.id)}/notes">${icon('note', 13)}${count.total} 批注</a>` : html`<span class="no-notes">—</span>`}
      ${count.open ? html`<a class="note-chip warn tabular" href="#/read/${encodeURIComponent(p.id)}/questions">${count.open} 疑问</a>` : ''}
    </div>
    <div class="entry-actions">
      <button class="btn btn-sm ${resume ? 'btn-primary' : 'btn-subtle'}" data-open="${p.id}">
        <span>${resume ? '继续阅读' : p.lastOpenedAt ? '续读' : '阅读'}</span>${icon('forward', 13)}
      </button>
      <span class="menu-wrap"><button class="icon-btn" data-menu="${p.id}" aria-label="更多" title="复盘、编辑、导出或删除">${icon('more', 16)}</button></span>
    </div>
  </article>`;
}

export function resultsView(list, view, hasPapers) {
  if (!list.length) return html`<div class="blank-slate">
    <div class="blank-icon">${icon(hasPapers ? 'search' : 'bookshelf', 24)}</div>
    <h2>${hasPapers ? '没有匹配当前筛选条件的文献' : '你的论文库还是空的'}</h2>
    <p>${hasPapers ? '试试放宽分类、状态或搜索词，以查看全部馆藏文献。' : '拖入本地 PDF 文件，或通过 arXiv 编号 / DOI 导入第一篇论文。'}</p>
    ${hasPapers
      ? html`<button class="btn" data-reset>清除筛选，显示全部</button>`
      : html`<div class="row"><button class="btn btn-primary" data-import>${icon('plus', 15)} 选择本地 PDF</button><button class="btn" data-identifier>arXiv / DOI 导入</button></div>`}
  </div>`;
  return html`<div class="entries ${view}">
    <div class="list-labels" aria-hidden="true"><span>文献与题录</span><span>阅读状态</span><span>批注沉淀</span><span>操作</span></div>
    ${list.map(entry)}
  </div>`;
}
