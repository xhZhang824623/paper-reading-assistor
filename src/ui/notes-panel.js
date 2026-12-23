import { $, $$, html, render, relTime, confirmDialog } from './dom.js';
import { store } from '../state/store.js';
import { anchorLabel, dehyphenate, highlightColorMeta } from '../domain/anchors.js';
import { listeners, facets, queryInput } from './controls.js';
import { noteResults } from './reading-model.js';
import { icon } from './icons.js';
import { pinNoteCard } from './pip-cards.js';

const kinds = { all: '全部', comment: '笔记', question: '疑问', highlight: '高亮' };

function noteItem(n, selected) {
  const color = highlightColorMeta(n.color);
  const quote = dehyphenate(n.quote || '');
  const isQuestion = n.type === 'question';
  return html`<article class="note-card ${isQuestion && !n.resolved ? 'is-question' : ''}" data-note="${n.id}" aria-current="${String(selected)}">
    <header>
      <i class="hl-swatch ${color.id}" title="${color.label}"></i>
      <strong class="${isQuestion && !n.resolved ? 'text-warn' : ''}">${kinds[n.type]}${isQuestion && n.resolved ? ' · 已解决' : ''}</strong>
      <small>${relTime(n.at)}</small>
      <button class="icon-btn" data-pin-note="${n.id}" title="钉为画中画悬浮便签" aria-label="钉为悬浮便签">⚲</button>
      <button class="icon-btn" data-edit-note="${n.id}" title="${n.type === 'highlight' ? '补笔记或改颜色' : '编辑批注'}" aria-label="编辑批注">${icon('pen', 14)}</button>
      <button class="btn btn-ghost btn-sm" data-jump-note="${n.id}" title="回到原文">${anchorLabel(n.anchor)} ${icon('forward', 13)}</button>
    </header>
    <button class="note-preview" data-locate="${n.id}" title="点击定位到原文位置">
      ${quote ? html`<span class="note-quote hl-bar-${color.id}">${quote}</span>` : ''}
      ${n.text ? html`<span class="note-text">${n.text}</span>` : ''}
    </button>
    <footer>
      <span>批注操作</span>
      <button class="btn btn-ghost btn-sm" data-pin-note="${n.id}">⚲ 悬浮钉卡</button>
      <button class="btn btn-ghost btn-sm" data-del-note="${n.id}">删除</button>
      ${isQuestion ? html`<button class="btn btn-ghost btn-sm" data-resolve="${n.id}">${n.resolved ? '重新打开' : '标为已解决'}</button>` : ''}
    </footer>
  </article>`;
}

export function createNotesPanel(body, ctx) {
  const events = listeners();
  const filters = { q: '', kind: 'all', newest: false, current: false, open: false };
  let selected = '', page = 1;
  const notes = () => store.state.notes.filter(n => n.paperId === ctx.paper.id);

  function mount() {
    render(body, html`<div class="note-filters">
      ${queryInput('noteSearch', '查找笔记与原文摘录', filters.q)}
      <div id="noteKinds"></div>
      <div class="note-scope">
        ${ctx.hasPageScope() ? html`<label><input type="checkbox" data-current ${filters.current ? 'checked' : ''}> 仅看本页 <span id="notePage"></span></label>` : ''}
        <label data-unanswered><input type="checkbox" data-open-questions ${filters.open ? 'checked' : ''}> 仅看待解</label>
        <button data-sort-notes class="btn btn-ghost btn-sm"></button>
      </div>
    </div><div class="notes-list"></div>`);
    body.scrollTop = 0;
  }

  function draw(reset = false) {
    const listEl = $('.notes-list', body);
    if (!listEl) return;
    const items = notes();
    const pending = filters.kind === 'question' && filters.open;
    const { total, list } = noteResults(items, { ...filters, page: filters.current ? page : null });
    const shown = pending ? list.filter(n => !n.resolved) : list;
    render($('#noteKinds', body), facets(kinds, total, filters.kind, '批注类型'));
    const num = $('#notePage', body);
    if (num) num.textContent = 'P.' + page;
    $('[data-unanswered]', body).hidden = filters.kind !== 'question';
    $('[data-sort-notes]', body).textContent = filters.newest ? '最新优先 ↓' : '原文顺序 ↓';
    render(listEl, shown.length ? shown.map(n => noteItem(n, selected === n.id)) :
      html`<div class="blank-slate note-blank">
        <div class="blank-icon">${icon('note', 20)}</div>
        ${items.length ? html`<p>没有匹配当前筛选条件的批注</p><button data-reset-notes class="btn btn-sm">显示全部批注</button>` :
          html`<div class="notes-guide">在原文划词弹出焦点工具条：一键高亮、写随笔、标待解疑问或钉为悬浮便签</div>`}
      </div>`);
    if (reset) body.scrollTop = 0;
  }

  function reset(kind = 'all') {
    Object.assign(filters, { kind, q: '', current: false, open: kind === 'question' });
    mount();
    draw();
  }

  function reveal(id) {
    selected = id;
    if (!$$('.note-card', body).some(el => el.dataset.note === id)) reset();
    else draw();
    const el = $$('.note-card', body).find(el => el.dataset.note === id);
    if (!el) return false;
    const top = el.getBoundingClientRect().top - body.getBoundingClientRect().top;
    body.scrollTop += top - $('.note-filters', body).offsetHeight - 6;
    el.classList.add('flash');
    return true;
  }

  function select(item) {
    selected = item.dataset.note;
    for (const el of $$('.note-card', body)) el.setAttribute('aria-current', String(el === item));
  }

  events.on(body, 'input', e => {
    if (e.target.id !== 'noteSearch') return;
    filters.q = e.target.value;
    draw(true);
  });
  events.on(body, 'change', e => {
    if (e.target.matches('[data-current]')) filters.current = e.target.checked;
    else if (e.target.matches('[data-open-questions]')) filters.open = e.target.checked;
    else return;
    draw(true);
  });
  events.on(body, 'click', async e => {
    const b = e.target.closest('button');
    if (!b || !$('.notes-list', body)) return;
    const d = b.dataset;
    if (d.facet) {
      filters.kind = d.facet;
      draw(true);
      $('#noteKinds [aria-pressed=true]', body)?.focus({ preventScroll: true });
      return;
    }
    if ('sortNotes' in d) { filters.newest = !filters.newest; draw(true); return; }
    if ('resetNotes' in d) { reset(); return; }
    const card = b.closest('.note-card');
    if (!card) return;
    const n = notes().find(n => n.id === card.dataset.note);
    if (!n) return;
    if (d.pinNote) {
      pinNoteCard({ paper: ctx.paper, note: n });
      return;
    }
    if (d.jumpNote || d.locate) { select(card); ctx.onJump(n.anchor, n.quote); }
    if (d.editNote) ctx.onEditNote(n, b.getBoundingClientRect());
    if (d.delNote) {
      if (!await confirmDialog({ title: '删除这条批注？', message: '高亮和文字都会删除。', confirmText: '删除', danger: true })) return;
      store.state.notes = store.state.notes.filter(x => x.id !== n.id);
      store.save();
      ctx.onNotesChanged();
    }
    if (d.resolve) { n.resolved = !n.resolved; store.save(); draw(); }
  });

  return {
    show() { if (!$('.notes-list', body)) mount(); draw(); },
    updatePage() {
      const current = ctx.getCurrentPage() || 1;
      if (current === page) return;
      page = current;
      if (filters.current) draw(true);
      else if ($('#notePage', body)) $('#notePage', body).textContent = 'P.' + page;
    },
    reset, reveal, destroy: events.dispose,
  };
}
