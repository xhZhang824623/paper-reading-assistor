// ⑤ 阅读流阶段看板墙（Stage Kanban Board）+ 极简高密度列表双视图渲染器
// 三泳道（INBOX · 待初筛 / DEEP READING · 精读中 / SYNTHESIZED · 已归档沉淀），支持真实拖拽流转与 Space 空格键速览抽屉。

import { html } from './dom.js';
import { icon } from './icons.js';
import { queryInput, selectInput } from './controls.js';
import { PAPER_STATUS, CATEGORIES } from '../state/schema.js';
import { statusOptions } from './paper-edit.js';
import { paperSource } from './import.js';
import { isRawIdentifierTitle } from './reading-model.js';
import { KANBAN_STAGES, groupPapersByStage, stageOfStatus } from './v4-state.js';

export const groups = { all: '全部', reading: '精读中', marked: '有批注', questions: '待解疑问' };
export const sorts = { recent: '最近阅读', added: '最近导入', marked: '批注最多', title: '按标题', year: '出版年份' };

export function libraryPage(filters, boardMode = 'kanban') {
  return html`<section class="page library kanban-workspace">
    <header class="v4-top-bar">
      <div class="v4-top-left">
        <div class="v4-topic-pill">
          <span class="v4-topic-prefix">专题:</span>
          ${selectInput('libCategory', '专题分类', { '': '全部论文', ...Object.fromEntries(CATEGORIES.map(c => [c, c])) }, filters.category)}
        </div>
        ${queryInput('libSearch', '筛选标题、作者、标签或摘要…', filters.q, '/')}
        <span class="v4-hint-pill">拖拽卡片流转阅读阶段 · 按 <kbd>Space</kbd> 速览</span>
        <small id="libCount" class="v4-count-pill tabular" aria-live="polite"></small>
      </div>

      <div class="v4-top-right">
        <div class="v4-filter-compact">
          <button type="button" class="btn btn-ghost btn-sm" data-clear hidden>重置筛选</button>
          ${selectInput('libStatus', '状态筛选', { '': '全部状态', ...PAPER_STATUS }, filters.status)}
          ${selectInput('libSort', '排序方式', sorts, filters.sort)}
        </div>
        <div class="v4-view-pill" role="group" aria-label="视图模式切换">
          <button type="button" data-board-mode="kanban" aria-pressed="${String(boardMode === 'kanban')}">
            ${icon('kanban', 14)}<span>阅读流看板</span>
          </button>
          <button type="button" data-board-mode="list" aria-pressed="${String(boardMode === 'list')}">
            ${icon('list', 14)}<span>极简列表</span>
          </button>
        </div>
        <button type="button" class="btn btn-primary btn-sm v4-import-btn" data-import>${icon('plus', 14)}<span>导入 PDF</span></button>
        <details class="menu-wrap" id="libMore">
          <summary class="icon-btn v4-more-btn" title="arXiv / DOI 导入与 BibTeX 导出" aria-label="其他导入与导出">${icon('more', 16)}</summary>
          <div class="menu">
            <button type="button" data-identifier>从 arXiv / DOI 导入</button>
            <button type="button" data-export-bib>导出筛选结果 BibTeX</button>
            <a href="#/knowledge">专题文献横向对比矩阵…</a>
            <a href="#/settings">存储与备份恢复…</a>
          </div>
        </details>
        <button type="button" class="v4-cmd-pill" data-open-cmd title="呼出 Raycast 级 ⌘K 双栏实时预览命令中枢">
          <span>⌘K 全局命令</span>
        </button>
      </div>
    </header>

    <div class="v4-sub-bar">
      <div id="libGroups"></div>
    </div>

    <div id="libResults" class="v4-results-host"></div>
    <aside class="quick-inspector-sheet" id="quickInspector" hidden aria-label="文献速览与复盘抽屉"></aside>
  </section>`;
}

function progressPercent(p) {
  if (['read', 'reviewed', 'archived'].includes(p.status)) return 100;
  if (Number.isFinite(p.readerPos?.fraction)) {
    const pg = Math.max(1, p.readerPos?.page || 1);
    return Math.min(94, Math.max(12, Math.round((p.readerPos.fraction + (pg - 1) * 0.16) * 100)));
  }
  return p.lastOpenedAt ? 22 : 0;
}

function renderKanbanCard({ paper: p, count, resume }, selectedId = '') {
  const rawTitle = isRawIdentifierTitle(p.title, p.fileName);
  const stage = stageOfStatus(p.status);
  const curPage = p.hasPdf && (p.lastOpenedAt || p.readerPos?.page > 1) ? `P.${String(p.readerPos?.page || 1).padStart(2, '0')}` : '';
  const venueLabel = p.venue || (p.category !== '未分类' ? p.category : '');
  const yearLabel = p.year && !String(venueLabel).includes(String(p.year)) ? p.year : '';
  const eyebrowBits = [venueLabel, yearLabel, curPage].filter(Boolean);
  const visibleTags = (p.tags || []).filter(t => !(p.demo && t === '示例')).slice(0, 3);
  const pct = progressPercent(p);
  const isSelected = selectedId === p.id;

  const nextStageBtn = stage === 'inbox'
    ? html`<button type="button" class="card-stage-hop" data-hop-stage="reading" data-hop-id="${p.id}" title="移入「精读中」泳道">精读 →</button>`
    : stage === 'reading'
      ? html`<button type="button" class="card-stage-hop" data-hop-stage="synthesized" data-hop-id="${p.id}" title="移入「已归档沉淀」泳道">沉淀 ✓</button>`
      : html`<button type="button" class="card-stage-hop" data-hop-stage="reading" data-hop-id="${p.id}" title="移回「精读中」">重读 ↺</button>`;

  return html`<article
    class="library-entry kanban-card ${resume ? 'latest' : ''} ${isSelected ? 'is-selected' : ''}"
    draggable="true"
    tabindex="0"
    data-id="${p.id}"
    data-stage="${stage}">
    <div class="kcard-eyebrow">
      <span class="kcard-venue truncate">${eyebrowBits.join(' · ') || PAPER_STATUS[p.status]}</span>
      <div class="kcard-badges">
        ${p.status === 'parked' ? html`<span class="badge">搁置</span>` : ''}
        ${p.status === 'reviewed' ? html`<span class="badge badge-ok">已复盘</span>` : ''}
        ${p.demo ? html`<span class="badge">示例</span>` : ''}
        ${!p.hasPdf && !p.demo ? html`<span class="badge badge-warn">无 PDF</span>` : ''}
      </div>
    </div>

    <div class="entry-info">
      <h3 class="kcard-title ${rawTitle ? 'is-raw-title' : ''}">
        <a class="${resume ? 'resume' : ''}" href="#/read/${encodeURIComponent(p.id)}">${p.title}</a>
      </h3>
      <div class="kcard-authors">
        ${p.authors
          ? html`<span class="truncate">${p.authors}</span>`
          : (!p.demo ? html`<button type="button" class="meta-fill-btn" data-edit-row="${p.id}">${icon('pen', 11)} 补充作者题录</button>` : '')}
      </div>
      ${visibleTags.length ? html`<div class="kcard-tags">${visibleTags.map(t => html`<span class="tag">${t}</span>`)}</div>` : ''}
    </div>

    ${pct > 0 ? html`<div class="kcard-progress" title="阅读进度 ${pct}%"><i style="width:${pct}%"></i></div>` : ''}

    <footer class="kcard-foot">
      <div class="entry-notes kcard-notes">
        ${count.total ? html`<a class="note-chip tabular" href="#/read/${encodeURIComponent(p.id)}/notes">${icon('note', 12)}${count.total} 批注</a>` : html`<span class="kcard-muted-chip">待标注</span>`}
        ${count.open ? html`<a class="note-chip warn tabular" href="#/read/${encodeURIComponent(p.id)}/questions">${count.open} 疑问</a>` : ''}
      </div>
      <div class="entry-actions kcard-actions">
        ${nextStageBtn}
        <button type="button" class="btn btn-ghost btn-sm kcard-inspect-btn" data-inspect="${p.id}" title="空格键速览题录与复盘 (Space)">速览</button>
        <button type="button" class="btn btn-sm ${resume ? 'btn-primary' : 'btn-subtle'}" data-open="${p.id}">
          <span>${resume ? '继续' : '阅读'}</span>
        </button>
        <span class="menu-wrap"><button type="button" class="icon-btn" data-menu="${p.id}" aria-label="更多" title="复盘、编辑、导出或删除">${icon('more', 15)}</button></span>
      </div>
    </footer>
  </article>`;
}

function renderHighDensityRow({ paper: p, count, resume }, selectedId = '') {
  const rawTitle = isRawIdentifierTitle(p.title, p.fileName);
  const meta = [p.authors, p.year, p.venue].filter(Boolean).join(' · ');
  const curPage = p.hasPdf && p.lastOpenedAt ? (p.readerPos?.page || 1) : null;
  const srcLink = paperSource(p);
  const hasTopic = p.category && p.category !== '未分类';
  const visibleTags = (p.tags || []).filter(t => !(p.demo && t === '示例')).slice(0, 3);
  const isSelected = selectedId === p.id;

  return html`<article
    class="library-entry hd-row ${resume ? 'latest' : ''} ${isSelected ? 'is-selected' : ''}"
    tabindex="0"
    data-id="${p.id}">
    <div class="entry-info">
      <h3 class="${rawTitle ? 'is-raw-title' : ''}">
        <a class="${resume ? 'resume' : ''}" href="#/read/${encodeURIComponent(p.id)}">${p.title}</a>
      </h3>
      <div class="entry-meta">
        ${meta ? html`<span class="meta-authors">${meta}</span>` : (!p.demo ? html`<button type="button" class="meta-fill-btn" data-edit-row="${p.id}">${icon('pen', 11)} 补充题录</button>` : '')}
        ${hasTopic ? html`<span class="meta-cat">${p.category}</span>` : ''}
        ${visibleTags.map(t => html`<span class="tag">${t}</span>`)}
        ${srcLink ? html`<span class="meta-src">${srcLink}</span>` : ''}
        ${p.demo ? html`<span class="badge">示例</span>` : ''}
      </div>
    </div>
    <div class="entry-progress">
      <select class="status-select" data-state="${p.status}" data-status="${p.id}" aria-label="阅读状态">${statusOptions(p.status)}</select>
      ${curPage ? html`<span class="page-pill">P.${curPage}</span>` : ''}
    </div>
    <div class="entry-notes">
      ${count.total ? html`<a class="note-chip tabular" href="#/read/${encodeURIComponent(p.id)}/notes">${icon('note', 12)}${count.total} 批注</a>` : html`<span class="no-notes">—</span>`}
      ${count.open ? html`<a class="note-chip warn tabular" href="#/read/${encodeURIComponent(p.id)}/questions">${count.open} 疑问</a>` : ''}
    </div>
    <div class="entry-actions">
      <button type="button" class="btn btn-ghost btn-sm" data-inspect="${p.id}" title="速览 (Space)">速览</button>
      <button type="button" class="btn btn-sm ${resume ? 'btn-primary' : 'btn-subtle'}" data-open="${p.id}">
        <span>${resume ? '继续阅读' : p.lastOpenedAt ? '续读' : '阅读'}</span>${icon('forward', 13)}
      </button>
      <span class="menu-wrap"><button type="button" class="icon-btn" data-menu="${p.id}" aria-label="更多" title="更多操作">${icon('more', 16)}</button></span>
    </div>
  </article>`;
}

export function resultsView(list, boardMode = 'kanban', hasPapers = false, selectedId = '') {
  if (!list.length) {
    return html`<div class="blank-slate">
      <div class="blank-icon">${icon(hasPapers ? 'search' : 'kanban', 24)}</div>
      <h2>${hasPapers ? '没有匹配当前筛选条件的文献' : '你的研究阅读流看板还是空的'}</h2>
      <p>${hasPapers ? '试试放宽专题分类、阅读状态或搜索词，以显示全部文献。' : '将本地 PDF 拖入窗口，或通过 arXiv 编号 / DOI 导入第一篇论文。'}</p>
      ${hasPapers
        ? html`<button type="button" class="btn" data-reset>清除筛选，显示全部</button>`
        : html`<div class="row"><button type="button" class="btn btn-primary" data-import>${icon('plus', 15)} 选择本地 PDF</button><button type="button" class="btn" data-identifier>arXiv / DOI 导入</button></div>`}
    </div>`;
  }

  if (boardMode === 'list') {
    return html`<div class="entries list hd-list">
      <div class="list-labels" aria-hidden="true"><span>文献与题录</span><span>阅读阶段</span><span>批注沉淀</span><span>操作</span></div>
      ${list.map(row => renderHighDensityRow(row, selectedId))}
    </div>`;
  }

  const grouped = groupPapersByStage(list);
  return html`<div class="kanban-board" role="region" aria-label="阅读流三阶段看板">
    ${KANBAN_STAGES.map(st => {
      const items = grouped[st.id] || [];
      return html`<section
        class="kanban-lane"
        data-stage="${st.id}"
        aria-label="${st.code} · ${st.label}">
        <header class="kanban-lane-head">
          <div class="kanban-lane-title">
            <span class="kanban-code">${st.code}</span>
            <span class="kanban-dot">·</span>
            <strong>${st.label}</strong>
          </div>
          <span class="kanban-count tabular">${String(items.length).padStart(2, '0')}</span>
        </header>
        <div class="kanban-lane-body" data-lane-drop="${st.id}">
          ${items.length
            ? items.map(row => renderKanbanCard(row, selectedId))
            : html`<div class="kanban-lane-empty">将论文卡片拖入此处流转至「${st.label}」</div>`}
        </div>
      </section>`;
    })}
  </div>`;
}
