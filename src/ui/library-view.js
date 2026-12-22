import { html } from './dom.js';
import { icon } from './icons.js';
import { queryInput, selectInput } from './controls.js';
import { PAPER_STATUS, CATEGORIES } from '../state/schema.js';
import { statusOptions } from './paper-edit.js';
import { paperSource } from './import.js';

export const groups = { all: '全部', reading: '阅读中', marked: '有批注', questions: '待解疑问' };
export const sorts = { recent: '最近阅读', added: '最近导入', marked: '批注最多', title: '按标题', year: '出版年份' };

export function libraryPage(filters) {
  return html`<section class="library">
    <header class="library-heading">
      <h1>论文库 <small id="libCount" aria-live="polite"></small></h1>
      ${queryInput('libSearch', '搜索标题、作者、标签、DOI 或摘要', filters.q, '/')}
      <div class="row">
        <button class="btn btn-primary" data-import>${icon('plus')} 导入 PDF</button>
        <details class="menu-wrap" id="libMore">
          <summary class="icon-btn" title="导入与导出" aria-label="其他导入与导出">${icon('more')}</summary>
          <div class="menu"><button data-identifier>从 arXiv / DOI 导入</button><button data-export-bib>导出 BibTeX</button></div>
        </details>
      </div>
    </header>
    <div class="library-tools">
      <div id="libGroups"></div>
      <div class="library-filters">
        <button class="btn btn-ghost" data-clear hidden>重置</button>
        ${selectInput('libCategory', '分类', { '': '全部分类', ...Object.fromEntries(CATEGORIES.map(c => [c,c])) }, filters.category)}
        ${selectInput('libStatus', '状态', { '': '全部状态', ...PAPER_STATUS }, filters.status)}
        ${selectInput('libSort', '排序', sorts, filters.sort)}
        <div class="seg">${[['list','列表'],['cards','卡片']].map(([v, name]) => html`<button data-view="${v}" title="${name}" aria-label="${name}">${icon(v)}</button>`)}</div>
      </div>
    </div>
    <div id="libResults"></div>
  </section>`;
}

function entry({ paper: p, count, resume }) {
  const meta = [p.authors, p.year, p.venue].filter(Boolean).join(' · ');
  const page = p.hasPdf && p.lastOpenedAt ? '第 ' + (p.readerPos?.page || 1) + ' 页' : '';
  return html`<article class="library-entry ${resume ? 'latest' : ''}" data-id="${p.id}">
    <div class="entry-info">
      <h3><a class="${resume ? 'resume' : ''}" href="#/read/${p.id}">${p.title}</a></h3>
      <div class="entry-meta">${meta || '作者、年份待补充'} ${paperSource(p)}
        ${p.demo ? html`<span class="badge">教学示例</span>` : ''}
        ${!p.hasPdf && !p.demo ? html`<span class="badge badge-warn">无 PDF</span>` : ''}
        ${p.noAI ? html`<span class="badge">不发 AI</span>` : ''}
      </div>
      <div class="entry-topic">${[p.category, ...p.tags].join('　·　')}</div>
      ${p.abstract ? html`<details class="entry-summary"><summary>摘要</summary><p>${p.abstract}</p></details>` : ''}
    </div>
    <div class="entry-progress">
      <select class="status-select" data-state="${p.status}" data-status="${p.id}" aria-label="阅读状态">${statusOptions(p.status)}</select>
      ${page ? html`<span>${page}</span>` : ''}
    </div>
    <div class="entry-notes">${count.total ? html`<a href="#/read/${p.id}/notes">${icon('note',16)}${count.total} 条批注</a>` : html`<span>暂无批注</span>`}
      ${count.open ? html`<a href="#/read/${p.id}/questions">${count.open} 个待解疑问</a>` : ''}
    </div>
    <div class="entry-actions">
      <button class="btn ${resume ? 'btn-primary' : 'btn-ghost'}" data-open="${p.id}">${resume ? '继续阅读' : p.lastOpenedAt ? '续读' : '阅读'}${icon(resume ? 'forward' : 'next', 16)}</button>
      <span class="menu-wrap"><button class="icon-btn" data-menu="${p.id}" aria-label="更多" title="复盘、编辑、导出或删除">${icon('more')}</button></span>
    </div>
  </article>`;
}

export function resultsView(list, view, hasPapers) {
  if (!list.length) return html`<div class="blank-slate">
    ${icon(hasPapers ? 'search' : 'library', 32)}
    <h2>${hasPapers ? '没有符合条件的论文' : '从第一篇论文开始'}</h2>
    ${hasPapers ? html`<button class="btn" data-reset>清除筛选，显示全部</button>`
      : html`<button class="btn" data-import>选择 PDF 或拖入文件</button>`}
  </div>`;
  return html`<div class="entries ${view}"><div class="list-labels" aria-hidden="true"><span>论文</span><span>阅读进度</span><span>批注</span></div>${list.map(entry)}</div>`;
}
