// Knowledge page (#/knowledge): unified cross-paper research stream (questions, notes, highlights, paper reviews & concepts/vocab) + shared editors.
import { store } from '../state/store.js';
import { ACTION_NAMES, PAPER_STATUS, newKnowledge } from '../state/schema.js';
import { $, $$, html, render, fmtDate, relTime, modal, closeModal, confirmDialog, download, toast, markdownLite } from './dom.js';
import { icon } from './icons.js';
import { queryInput, facets, selectInput, listeners, mobileNavButton, sidebarExpandButton } from './controls.js';
import { knowledgeStream } from './reading-model.js';
import { applyRecall, scheduleFirstReview, dueItems } from '../domain/review.js';
import { knowledgeMarkdown } from '../domain/export.js';
import { recentLookups, addToVocab } from '../domain/vocab.js';
import { KINDS, KIND_LABELS, STATUS_LABELS, parseGlossary, findByTerm, isSingleWordTerm } from '../domain/knowledge.js';
import { anchorLabel, dehyphenate, highlightColorMeta } from '../domain/anchors.js';
import { renderMath } from './math.js';
import { renderDiagrams } from './mermaid.js';
import { renderSvgFigures } from './figures.js';

const segments = {
  all: '全部',
  question: '疑问',
  comment: '笔记',
  highlight: '高亮',
  review: '复盘',
  term: '术语',
};

const filters = { segment: 'all', termKind: '', termStatus: '', q: '' };
let events = null;

const EMPTY_HINT = {
  all: '跨文献的批注、待解疑问、高亮摘录、论文复盘与概念词条都会自动汇聚到这里。在 PDF 阅读器中划词即可开始沉淀。',
  question: '暂无疑问记录。阅读论文时选中困惑段落点「提疑问」，或将 AI 解释标记为「仍不理解」，即可在此统一追踪。',
  comment: '暂无个人笔记。阅读时选中原文按 B 键即可随手写下批注思考。',
  highlight: '暂无高亮摘录。阅读时选中原文按 H 键或点击四色圆点即可高亮关键句。',
  review: '暂无论文复盘。完成阶段阅读后写下核心总结与研究收获，这里会形成你的文献综述卡片。',
  term: '暂无概念或生词条目。阅读时可将解释存为概念、查词加入生词本，或点击右上角「＋ 新建词条」。',
};

const FIELD_LABELS = {
  concept: { term: '概念名称', meaning: '定义（它是什么，一两句）', note: '我的理解（为什么重要、和我的研究的关系）', example: '例子（可选）', missing: '还没写定义' },
  word: { term: '单词', meaning: '释义', note: '备注（可选）', example: '例句（可选）', missing: '还没写释义' },
  phrase: { term: '表达 / 句式', meaning: '含义与用法', note: '备注（可选）', example: '我的例句（写作时能直接用）', missing: '还没写含义' },
};

export function kindBadge(kind) { return html`<span class="badge badge-${kind}">${KIND_LABELS[kind] || kind}</span>`; }
export function statusBadge(k, due = false) {
  return due ? html`<span class="badge badge-warn">到期复习</span>` : html`<span class="badge ${k.status === 'known' ? 'badge-ok' : ''}">${STATUS_LABELS[k.status] || k.status}</span>`;
}

export function destroy() {
  events?.dispose();
  events = null;
}

function renderAnnotationCard(item) {
  const color = highlightColorMeta(item.color);
  const quote = dehyphenate(item.quote || '');
  const isQuestion = item.streamKind === 'question';
  const badgeClass = isQuestion ? (item.resolved ? 'badge-ok' : 'badge-warn') : item.streamKind === 'comment' ? 'badge-accent' : '';
  const badgeText = isQuestion ? (item.resolved ? '疑问 · 已解决' : '待解疑问') : item.streamKind === 'comment' ? '笔记' : '高亮';

  return html`<article class="k-card" data-stream-id="${item.id}">
    <header class="k-card-head">
      <i class="hl-swatch ${color.id}" title="${color.label}"></i>
      <span class="badge ${badgeClass}">${badgeText}</span>
      <span class="k-card-time">${relTime(item.at)}</span>
      <div class="k-card-spacer"></div>
      ${item.note && isQuestion ? html`<button type="button" class="btn btn-ghost btn-sm" data-resolve-note="${item.note.id}">${item.resolved ? '重新打开' : '标为已解决'}</button>` : ''}
      ${item.note ? html`<button type="button" class="icon-btn" data-del-note="${item.note.id}" title="删除批注" aria-label="删除批注">${icon('trash', 14)}</button>` : ''}
    </header>
    ${quote ? html`<blockquote class="k-quote hl-bar-${color.id}">${quote}</blockquote>` : ''}
    ${item.text ? html`<div class="k-body">${item.text}</div>` : ''}
    <footer class="k-card-foot">
      <a class="k-source-link truncate" href="${item.href}" title="${item.paperTitle}">${icon('file', 13)}<span>${item.paperTitle}</span></a>
      ${item.page ? html`<span class="page-pill">P.${item.page}</span>` : ''}
      <a class="btn btn-sm btn-subtle k-jump-btn" href="${item.href}"><span>跳回原文</span>${icon('forward', 13)}</a>
    </footer>
  </article>`;
}

function renderReviewCard(item) {
  return html`<article class="k-card k-card-review" data-stream-id="${item.id}">
    <header class="k-card-head">
      <span class="badge badge-accent">论文复盘</span>
      <span class="badge ${item.paperStatus === 'reviewed' ? 'badge-ok' : ''}">${PAPER_STATUS[item.paperStatus] || '草稿'}</span>
      <span class="k-card-time">${fmtDate(item.at)}</span>
    </header>
    <h3 class="k-review-title"><a href="${item.href}">${item.paperTitle}</a></h3>
    <div class="k-review-grid">
      ${item.summary ? html`<div class="k-review-block"><small>核心总结</small><p class="clamp-3">${item.summary}</p></div>` : ''}
      ${item.takeaways ? html`<div class="k-review-block"><small>研究收获</small><p class="clamp-3">${item.takeaways}</p></div>` : ''}
      ${item.gaps ? html`<div class="k-review-block"><small>待解问题</small><p class="clamp-2">${item.gaps}</p></div>` : ''}
      ${!item.summary && !item.takeaways && !item.gaps && item.aiSummary ? html`<div class="k-review-block"><small>AI 证据草稿</small><p class="clamp-3">${item.aiSummary.replace(/[#*`]/g, '')}</p></div>` : ''}
    </div>
    <footer class="k-card-foot">
      <a class="k-source-link truncate" href="${item.readHref}">${icon('book', 13)}<span>打开原文阅读器</span></a>
      <a class="btn btn-sm btn-subtle k-jump-btn" href="${item.href}"><span>查看完整复盘</span>${icon('forward', 13)}</a>
    </footer>
  </article>`;
}

function renderTermCard(item) {
  const k = item.knowledge;
  const ev = item.event;
  const ctxs = k.contexts || [];
  const jumpLabel = item.exactAnchor ? '跳回原文' : item.page ? `跳至第 ${item.page} 页` : '打开论文';
  return html`<article class="k-card k-card-term" data-k="${k.id}">
    <header class="k-card-head">
      ${kindBadge(k.kind)}
      <strong class="k-term-title">${k.term}</strong>
      ${k.kind === 'word' && k.phonetic ? html`<span class="muted small">/${k.phonetic}/</span>` : ''}
      ${statusBadge(k, item.due)}
      <div class="k-card-spacer"></div>
      ${k.status === 'new' ? html`<button class="btn btn-sm" data-schedule="${k.id}">排入复习</button>`
        : k.status === 'known' ? '' : html`<button class="btn btn-sm btn-primary" data-recall="${k.id}" data-ok="1">记得</button><button class="btn btn-sm" data-recall="${k.id}" data-ok="0">不记得</button>`}
      ${ev && ev.response ? html`<button class="btn btn-sm btn-ghost" data-explain="${k.id}">${k.kind === 'concept' ? '查看解释' : '查看出处'}</button>` : ''}
      <button class="icon-btn" data-edit="${k.id}" title="编辑词条" aria-label="编辑">${icon('pen', 14)}</button>
      <button class="icon-btn" data-delete="${k.id}" title="删除词条" aria-label="删除">${icon('trash', 14)}</button>
    </header>
    <div class="k-def">${k.meaning || html`<span class="muted">${FIELD_LABELS[k.kind].missing}</span>`}</div>
    ${k.note ? html`<div class="k-note"><span class="k-label">我的理解</span>${k.note}</div>` : ''}
    ${k.example ? html`<div class="k-note"><span class="k-label">${k.kind === 'phrase' ? '我的例句' : '例子'}</span>${k.example}</div>` : ''}
    ${ctxs.length
      ? ctxs.slice(0, 2).map(c => html`<blockquote class="k-quote hl-bar-green">${c.sentence}</blockquote>`)
      : k.sourceQuote ? html`<blockquote class="k-quote hl-bar-green">${k.sourceQuote.slice(0, 220)}</blockquote>` : ''}
    <footer class="k-card-foot">
      ${k.paperId ? html`<a class="k-source-link truncate" href="${item.href}">${icon('file', 13)}<span>${item.paperTitle}</span></a>` : html`<span class="muted small">通用学术积累</span>`}
      ${item.page ? html`<span class="page-pill">P.${item.page}</span>` : ''}
      <span class="k-card-time">${fmtDate(k.createdAt)}${k.nextReviewAt && k.status !== 'known' ? ` · 下次复习 ${fmtDate(k.nextReviewAt)}` : ''}</span>
      ${k.paperId ? html`<a class="btn btn-sm btn-subtle k-jump-btn" href="${item.href}"><span>${jumpLabel}</span>${icon('forward', 13)}</a>` : ''}
    </footer>
  </article>`;
}

export function show(container) {
  destroy();
  const mountEvents = events = listeners();
  const s = store.state;

  function draw(preserveFocus = false) {
    if (events !== mountEvents) return;
    const now = new Date().toISOString();
    const dueIds = new Set(dueItems(s.knowledge, now).map(k => k.id));
    const { list, total } = knowledgeStream(s, { ...filters, dueIds });
    const lookups = recentLookups(s, 20);
    const paperTitle = id => s.papers.find(p => p.id === id)?.title || '已删除的论文';
    const hasFilter = filters.q || filters.segment !== 'all' || filters.termKind || filters.termStatus;

    render($('#kFacets', container), facets(segments, total, filters.segment, '知识类型筛选'));
    const subWrap = $('#kTermFilters', container);
    if (subWrap) subWrap.hidden = filters.segment !== 'term';
    const clearBtn = $('[data-k-clear]', container);
    if (clearBtn) clearBtn.hidden = !hasFilter;
    $('#kCount', container).textContent = `${list.length} 条记录${dueIds.size ? ` · ${dueIds.size} 到期` : ''}`;

    render($('#kResults', container), list.length
      ? html`<div class="k-stream">${list.map(item =>
        item.streamKind === 'review' ? renderReviewCard(item)
          : item.streamKind === 'term' ? renderTermCard(item)
            : renderAnnotationCard(item))}</div>`
      : html`<div class="blank-slate">
        <div class="blank-icon">${icon(filters.q ? 'search' : 'layers', 24)}</div>
        <h2>${filters.q ? '没有匹配的知识或批注记录' : '这里还没有沉淀内容'}</h2>
        <p>${filters.q ? '尝试换一个关键词，或清除筛选条件查看全部跨文献记录。' : EMPTY_HINT[filters.segment]}</p>
        ${hasFilter
          ? html`<button class="btn" data-k-clear>重置筛选条件</button>`
          : html`<div class="row"><a class="btn btn-primary" href="#/library">前往论文库阅读</a><button class="btn" data-add>${icon('plus', 15)} 手动添加词条</button></div>`}
      </div>`);

    const lookupHost = $('#kLookups', container);
    if (lookupHost) {
      const showLookups = (filters.segment === 'all' || filters.segment === 'term') && !filters.q && lookups.length > 0;
      lookupHost.hidden = !showLookups;
      if (showLookups) {
        render(lookupHost, html`<section class="section">
          <div class="section-head"><h2>近期查词候选</h2><small class="muted">查过两次以上的词优先排列，一键收入生词本排期复习</small></div>
          <div class="card">${lookups.map(l => html`<div class="item">
            <div class="item-main">
              <div class="item-title">${l.term} ${l.count > 1 ? html`<span class="badge badge-warn">查过 ${l.count} 次</span>` : ''}</div>
              <div class="item-meta">${l.meaning ? l.meaning + ' · ' : ''}<a href="#/read/${encodeURIComponent(l.paperId)}">${paperTitle(l.paperId)}</a> · ${fmtDate(l.at)}</div>
            </div>
            <div class="item-actions"><button class="btn btn-sm" data-add-lookup="${l.term}">${isSingleWordTerm(l.term) ? '加入生词本' : '存为表达'}</button></div>
          </div>`)}</div>
        </section>`);
      }
    }
    if (!preserveFocus) container.scrollTop = 0;
  }

  render(container, html`<section class="page knowledge-page">
    <header class="library-heading">
      <div class="page-title-group">
        ${mobileNavButton()}
        ${sidebarExpandButton()}
        <h1>知识 <small id="kCount" class="tabular" aria-live="polite"></small></h1>
      </div>
      ${queryInput('kSearch', '搜索跨文献疑问、笔记、原文摘录、复盘或词条', filters.q, '/')}
      <div class="library-cta">
        <button class="btn btn-primary" data-add>${icon('plus', 15)} 新建词条</button>
        <button class="btn" data-export title="导出知识条目 Markdown">导出 MD</button>
      </div>
    </header>
    <div class="library-tools">
      <div id="kFacets"></div>
      <div class="library-filters">
        <div id="kTermFilters" class="row" ${filters.segment === 'term' ? '' : 'hidden'}>
          ${selectInput('kKindSelect', '词条类别', { '': '全部类别', ...KIND_LABELS }, filters.termKind)}
          ${selectInput('kStatus', '复习状态', { '': '全部状态', due: '到期复习', learning: '学习中', new: '未排期', known: '已掌握' }, filters.termStatus)}
        </div>
        <button class="btn btn-ghost btn-sm" data-k-clear hidden>重置筛选</button>
      </div>
    </div>
    <div id="kResults"></div>
    <div id="kLookups" hidden></div>
  </section>`);

  draw();

  events.on($('#kSearch', container), 'input', e => {
    filters.q = e.target.value;
    draw(true);
  });
  events.on(container, 'change', e => {
    if (e.target.id === 'kKindSelect') { filters.termKind = e.target.value; draw(); }
    if (e.target.id === 'kStatus') { filters.termStatus = e.target.value; draw(); }
  });
  events.on(document, 'keydown', e => {
    if (e.isComposing || e.ctrlKey || e.altKey || e.metaKey || $('#modal').open) return;
    const search = $('#kSearch', container);
    if (!search) return;
    if (e.key === '/' && e.target !== search && !e.target.closest('input, textarea, select')) {
      e.preventDefault();
      search.focus();
      search.select();
    } else if (e.key === 'Escape' && e.target === search && search.value) {
      e.preventDefault();
      filters.q = search.value = '';
      draw(true);
    }
  });
  events.on(container, 'click', async e => {
    const b = e.target.closest('button');
    if (!b) return;
    const d = b.dataset;
    if (d.facet) {
      filters.segment = d.facet;
      draw();
      $('#kFacets [aria-pressed=true]', container)?.focus({ preventScroll: true });
      return;
    }
    if ('kClear' in d) {
      Object.assign(filters, { segment: 'all', termKind: '', termStatus: '', q: '' });
      $('#kSearch', container).value = '';
      if ($('#kKindSelect', container)) $('#kKindSelect', container).value = '';
      if ($('#kStatus', container)) $('#kStatus', container).value = '';
      draw();
      return;
    }
    if ('add' in d) editKnowledgeModal(null, () => { if (events === mountEvents) draw(true); }, { kind: filters.termKind || 'concept' });
    if ('export' in d) download(knowledgeMarkdown(s), 'knowledge.md', 'text/markdown');
    if (d.resolveNote) {
      const note = s.notes.find(n => n.id === d.resolveNote);
      if (note) { note.resolved = !note.resolved; store.save(); draw(true); }
    }
    if (d.delNote) {
      if (await confirmDialog({ title: '删除这条批注？', message: '对应的 PDF 高亮与文字都会删除。', confirmText: '删除', danger: true })) {
        if (events !== mountEvents) return;
        s.notes = s.notes.filter(n => n.id !== d.delNote);
        store.save();
        draw(true);
      }
    }
    if (d.addLookup) {
      const lookups = recentLookups(s, 30);
      const l = lookups.find(x => x.term === d.addLookup);
      const ev = s.events.filter(x => x.action === 'translate' && x.quote && x.quote.trim().toLowerCase() === d.addLookup.toLowerCase()).pop();
      const r = addToVocab(s, { term: d.addLookup, meaning: l ? l.meaning : '', paperId: l ? l.paperId : null, sentence: ev?.anchor?.quote || '', page: ev?.anchor?.page || null, sourceEventId: ev ? ev.id : null });
      store.save();
      toast(r.created ? `「${d.addLookup}」已加入生词本` : '已在生词本', { type: 'ok' });
      draw(true);
    }
    if (d.explain) {
      const k = s.knowledge.find(x => x.id === d.explain);
      const ev = k?.sourceEventId ? s.events.find(x => x.id === k.sourceEventId) : null;
      if (k && ev) explanationModal(k, ev);
    }
    if (d.schedule) {
      const i = s.knowledge.findIndex(k => k.id === d.schedule);
      if (i > -1) { s.knowledge[i] = scheduleFirstReview(s.knowledge[i]); store.save(); draw(true); }
    }
    if (d.recall) {
      const i = s.knowledge.findIndex(k => k.id === d.recall);
      if (i > -1) { s.knowledge[i] = applyRecall(s.knowledge[i], d.ok === '1'); store.save(); draw(true); }
    }
    if (d.edit) editKnowledgeModal(d.edit, () => { if (events === mountEvents) draw(true); });
    if (d.delete) {
      if (await confirmDialog({ title: '删除这条知识词条？', message: '删除后无法恢复。', confirmText: '删除', danger: true })) {
        if (events !== mountEvents) return;
        s.knowledge = s.knowledge.filter(k => k.id !== d.delete);
        store.save();
        draw(true);
      }
    }
  });
}

// Read the stored answer a concept came from, without leaving the page.
export function explanationModal(k, ev) {
  const s = store.state;
  const paper = s.papers.find(p => p.id === ev.paperId);
  const dlg = modal({ title: k.term, wide: true, body: html`
    <div class="small muted" style="margin-bottom:8px">${ACTION_NAMES[ev.action] || ev.action}${ev.model ? ' · ' + ev.model : ''} · ${fmtDate(ev.at)}${paper ? html` · <a href="#/read/${encodeURIComponent(paper.id)}" data-close-modal>${paper.title}</a>` : ''}${ev.anchor ? ' · ' + anchorLabel(ev.anchor) : ''}</div>
    ${ev.question ? html`<div class="k-q">${ev.question}</div>` : ''}
    ${ev.quote ? html`<div class="quote">${ev.quote.slice(0, 400)}</div>` : ''}
    <div class="md k-explain">${markdownLite(ev.response || '')}</div>
    <div class="modal-actions">${paper ? html`<a class="btn" href="#/read/${encodeURIComponent(paper.id)}" data-close-modal>回到论文</a>` : ''}<button class="btn btn-primary" data-cancel>关闭</button></div>` });
  dlg.querySelector('[data-cancel]').onclick = () => closeModal();
  $$('[data-close-modal]', dlg).forEach(a => a.addEventListener('click', () => closeModal()));
  renderMath(dlg); renderSvgFigures(dlg); renderDiagrams(dlg);
}

// Batch-create concepts from the glossary section of a whole-paper summary.
export function glossaryModal(ev, onDone) {
  const s = store.state;
  const entries = parseGlossary(ev.response);
  if (!entries.length) { toast('这条回答里没有找到术语表'); return; }
  const existing = t => findByTerm(s, t, ['concept']);
  const dlg = modal({ title: '导入术语表', wide: true, body: html`<form id="gForm">
    <p class="small muted">勾选要存为概念的术语，定义之后可以再改；已有同名概念的不会重复导入。每个概念都会记住它来自这条导读，可以随时「查看解释」。</p>
    <div class="g-list">${entries.map((g, i) => { const have = existing(g.term); return html`<label class="g-row ${have ? 'muted' : ''}"><input type="checkbox" name="g" value="${i}" ${have ? 'disabled' : 'checked'}><span><b>${g.term}</b>${have ? html` <span class="badge">已有</span>` : ''}<div class="small">${g.meaning}</div></span></label>`; })}</div>
    <label class="checkbox" style="margin-top:10px"><input type="checkbox" name="schedule"> 排入复习计划（1、3、7、14、30 天）</label>
    <div class="modal-actions"><button type="button" class="btn" data-cancel>取消</button><button class="btn btn-primary">导入所选</button></div></form>` });
  const form = $('#gForm', dlg);
  form.querySelector('[data-cancel]').onclick = () => closeModal();
  form.onsubmit = e => {
    e.preventDefault();
    const picked = $$('input[name=g]:checked', form).map(i => entries[Number(i.value)]);
    const schedule = form.elements.schedule.checked;
    let n = 0;
    for (const g of picked) {
      if (existing(g.term)) continue;
      let item = newKnowledge({ kind: 'concept', term: g.term, meaning: g.meaning, paperId: ev.paperId, sourceEventId: ev.id });
      if (schedule) item = scheduleFirstReview(item);
      s.knowledge.push(item); n++;
    }
    store.save(); closeModal();
    toast(n ? `已导入 ${n} 个概念` : '没有新的术语需要导入', { type: n ? 'ok' : undefined });
    if (onDone) onDone();
  };
}

export function editKnowledgeModal(id, onSaved, defaults = {}) {
  const s = store.state;
  const k = id ? s.knowledge.find(x => x.id === id) : null;
  if (id && !k) return;
  const v = f => (k ? k[f] : defaults[f]) || '';
  let kind = KINDS.includes(k ? k.kind : defaults.kind) ? (k ? k.kind : defaults.kind) : 'concept';
  const paperId = k ? k.paperId : defaults.paperId || s.current.paperId || (s.papers[0] && s.papers[0].id);
  const srcId = k ? k.sourceEventId : defaults.sourceEventId;
  const ev = srcId ? s.events.find(e => e.id === srcId) : null;
  const dlg = modal({ title: k ? '编辑条目' : '新建条目', body: html`<form id="kForm">
    <div class="field"><label>类型</label><div class="seg" id="kKind">${KINDS.map(x => html`<button type="button" data-kind="${x}" class="${x === kind ? 'active' : ''}">${KIND_LABELS[x]}</button>`)}</div></div>
    <div class="field"><label data-l="term"></label><input name="term" required value="${v('term')}"></div>
    <div class="field" data-f="phonetic"><label>音标（可选）</label><input name="phonetic" value="${v('phonetic')}"></div>
    <div class="field"><label data-l="meaning"></label><textarea name="meaning">${v('meaning')}</textarea></div>
    <div class="field"><label data-l="note"></label><textarea name="note" style="min-height:56px">${v('note')}</textarea></div>
    <div class="field"><label data-l="example"></label><textarea name="example" style="min-height:56px">${v('example')}</textarea></div>
    ${ev ? html`<p class="hint" style="margin:-4px 0 12px">关联了一条${ACTION_NAMES[ev.action] || ''}回答（${fmtDate(ev.at)}），保存后可以在条目上「查看解释」。</p>` : ''}
    ${!k && s.papers.length ? html`<div class="field"><label>所属论文</label><select name="paperId">${s.papers.map(p => html`<option value="${p.id}" ${p.id === paperId ? 'selected' : ''}>${p.title}</option>`)}</select></div>` : ''}
    <label class="checkbox"><input type="checkbox" name="schedule" ${k ? (k.status === 'learning' ? 'checked' : '') : (defaults.schedule === false ? '' : 'checked')}> 排入复习计划（1、3、7、14、30 天后各复习一次）</label>
    <div class="modal-actions"><button type="button" class="btn" data-cancel>取消</button><button class="btn btn-primary">保存</button></div></form>` });
  const form = $('#kForm', dlg);
  const applyKind = () => {
    $$('#kKind button', form).forEach(b => b.classList.toggle('active', b.dataset.kind === kind));
    const L = FIELD_LABELS[kind];
    for (const f of ['term', 'meaning', 'note', 'example']) form.querySelector(`[data-l="${f}"]`).textContent = L[f];
    form.querySelector('[data-f="phonetic"]').hidden = kind !== 'word';
  };
  $$('#kKind button', form).forEach(b => b.onclick = () => { kind = b.dataset.kind; applyKind(); });
  applyKind();
  form.querySelector('[data-cancel]').onclick = () => closeModal();
  form.onsubmit = e => {
    e.preventDefault();
    const f = form.elements;
    const patch = { kind, term: f.term.value.trim(), meaning: f.meaning.value.trim(), note: f.note.value.trim(), example: f.example.value.trim(), phonetic: kind === 'word' ? f.phonetic.value.trim() : (k ? k.phonetic : '') };
    if (!patch.term) return;
    if (k) {
      Object.assign(k, patch);
      if (f.schedule.checked && k.status === 'new') Object.assign(k, scheduleFirstReview(k));
    } else {
      let item = newKnowledge({ paperId: f.paperId ? f.paperId.value : paperId, sourceEventId: defaults.sourceEventId || null, sourceQuote: defaults.sourceQuote || '', contexts: defaults.contexts || [], ...patch });
      if (f.schedule.checked) item = scheduleFirstReview(item);
      s.knowledge.push(item);
    }
    const r = store.save();
    closeModal();
    if (r.ok) r.durable.then(() => toast(k ? '已存本机' : `已存为${KIND_LABELS[kind]}`, { type: 'ok' })).catch(() => {});
    if (onSaved) onSaved();
  };
  form.elements.term.focus();
}
