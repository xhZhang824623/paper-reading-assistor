// Home (阅读工作台): Hero resume card, unresolved questions with direct PDF anchor jump, recent notes & reviews, and reading rhythm.
import { importByIdentifierModal } from './import.js';
import { editPaperModal } from './paper-edit.js';
import { store } from '../state/store.js';
import { kindBadge } from './knowledge.js';
import { reviewPrompt } from '../domain/knowledge.js';
import { PAPER_STATUS } from '../state/schema.js';
import { $, $$, html, render, relTime, fmtDate } from './dom.js';
import { icon } from './icons.js';
import { listeners, mobileNavButton, sidebarExpandButton } from './controls.js';
import { isRawIdentifierTitle, paperJumpHref } from './reading-model.js';
import { dehyphenate, highlightColorMeta } from '../domain/anchors.js';
import { dueItems, upcomingItems, applyRecall, formatDuration, sessionDurationMs } from '../domain/review.js';
import { lastSession } from '../domain/session.js';
import { countByDay, heatmap, dayKey, weekSummary } from '../domain/stats.js';

let events = null;
let unsub = null;

export function destroy() {
  events?.dispose();
  events = null;
  if (unsub) {
    unsub();
    unsub = null;
  }
}

function sessionLine(p) {
  const s = lastSession(store.state, p.id);
  if (!s) return '尚未打开';
  const outcome = s.endedAt ? ({ finished: '上次读完', partial: '上次读了一部分', parked: '暂时搁置' })[s.outcome] || '上次阅读' : '正在精读';
  return `${outcome} · ${relTime(s.lastActiveAt || s.startedAt)} · ${formatDuration(sessionDurationMs(s))}`;
}

function collectActionableQuestions(s) {
  const paperMap = new Map(s.papers.map(p => [p.id, p]));
  const items = [];
  for (const n of s.notes) {
    if (n.type !== 'question' || n.resolved) continue;
    const p = paperMap.get(n.paperId);
    if (!p) continue;
    items.push({
      id: n.id,
      kind: 'note',
      paperId: p.id,
      paperTitle: p.title,
      page: n.anchor?.page || null,
      color: n.color || 'yellow',
      text: n.text || '待解疑问',
      quote: dehyphenate(n.quote || ''),
      at: n.at,
      href: paperJumpHref(p.id, { noteId: n.id }),
    });
  }
  for (const e of s.events) {
    if (e.feedback !== 'unclear') continue;
    const p = paperMap.get(e.paperId);
    if (!p) continue;
    items.push({
      id: e.id,
      kind: 'event',
      paperId: p.id,
      paperTitle: p.title,
      page: e.anchor?.page || null,
      color: 'yellow',
      text: e.question || '仍不理解的段落讨论',
      quote: dehyphenate(e.quote || ''),
      at: e.feedbackAt || e.at,
      href: paperJumpHref(p.id, { eventId: e.id }),
    });
  }
  return items.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
}

function collectRecentReflections(s) {
  const paperMap = new Map(s.papers.map(p => [p.id, p]));
  const items = [];
  for (const n of s.notes) {
    if (n.type !== 'comment' || !n.text) continue;
    const p = paperMap.get(n.paperId);
    if (!p) continue;
    items.push({
      kind: 'comment',
      id: n.id,
      paperId: p.id,
      paperTitle: p.title,
      page: n.anchor?.page || null,
      color: n.color || 'yellow',
      text: n.text,
      quote: dehyphenate(n.quote || ''),
      at: n.at,
      href: paperJumpHref(p.id, { noteId: n.id }),
    });
  }
  for (const [paperId, r] of Object.entries(s.reviews || {})) {
    const body = r?.human?.summary || r?.human?.takeaways || r?.ai?.summary || '';
    if (!body) continue;
    const p = paperMap.get(paperId);
    if (!p) continue;
    items.push({
      kind: 'review',
      id: paperId,
      paperId,
      paperTitle: p.title,
      page: null,
      color: 'green',
      text: body,
      quote: r?.human?.takeaways && r?.human?.summary ? r.human.takeaways : '',
      at: r.savedAt || r.draftAt || r.ai?.generatedAt || p.lastOpenedAt || p.createdAt,
      href: '#/review/' + encodeURIComponent(paperId),
    });
  }
  return items.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
}

export function show(container) {
  destroy();
  const mountEvents = events = listeners();
  unsub = store.subscribe(type => {
    if (type === 'metadata-enriched' && events === mountEvents) show(container);
  });
  const s = store.state;
  const today = dayKey(new Date());
  const byOpened = (a, b) =>
    (Number(Boolean(b.lastOpenedAt)) - Number(Boolean(a.lastOpenedAt)))
    || (b.lastOpenedAt || '').localeCompare(a.lastOpenedAt || '')
    || (Number(!b.demo) - Number(!a.demo))
    || (b.createdAt || '').localeCompare(a.createdAt || '');
  const activeReading = s.papers.filter(p => ['reading', 'parked'].includes(p.status)).sort(byOpened);
  const inbox = s.papers.filter(p => p.status === 'inbox').sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  const toReview = s.papers.filter(p => p.status === 'read').sort(byOpened);
  const heroPaper = activeReading[0] || inbox[0] || s.papers.slice().sort(byOpened)[0] || null;
  const queueList = [...activeReading, ...inbox].filter(p => p.id !== heroPaper?.id).slice(0, 4);

  const due = dueItems(s.knowledge);
  const upcoming = upcomingItems(s.knowledge);
  const questions = collectActionableQuestions(s);
  const reflections = collectRecentReflections(s);
  const week = weekSummary(s, today);
  const heat = heatmap(countByDay(s.events), today, 26);
  const paperTitle = id => s.papers.find(p => p.id === id)?.title || '已删除的论文';
  const dateline = new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
  const realPapers = s.papers.filter(p => !p.demo);

  const notesByPaper = id => s.notes.filter(n => n.paperId === id);
  const openQByPaper = id => s.notes.filter(n => n.paperId === id && n.type === 'question' && !n.resolved).length
    + s.events.filter(e => e.paperId === id && e.feedback === 'unclear').length;

  function renderHero(p) {
    if (!p) {
      return html`<section class="card desk-empty-hero">
        <div class="blank-icon">${icon('book', 24)}</div>
        <h2>导入第一篇 PDF 文献，开启沉浸式精读</h2>
        <p>支持将 PDF 直接拖入窗口，或通过 arXiv 编号 / DOI 自动抓取题录。在原文上划词即可高亮、记笔记、留疑问与复盘沉淀。</p>
        <div class="row" style="justify-content:center;margin-top:6px">
          <button class="btn btn-primary" data-import>${icon('plus', 15)} 导入本地 PDF</button>
          <button class="btn" data-identifier>arXiv / DOI 导入</button>
        </div>
      </section>`;
    }
    const rawTitle = isRawIdentifierTitle(p.title, p.fileName);
    const meta = [p.authors, p.year, p.venue].filter(Boolean).join(' · ');
    const pNotes = notesByPaper(p.id).length;
    const pQuestions = openQByPaper(p.id);
    const curPage = p.hasPdf ? (p.readerPos?.page || 1) : null;
    const pct = p.status === 'reviewed' || p.status === 'read' ? 100
      : Number.isFinite(p.readerPos?.fraction) ? Math.min(96, Math.max(12, Math.round((p.readerPos.fraction + (curPage - 1) * 0.18) * 100)))
      : p.lastOpenedAt ? 24 : 6;

    return html`<section class="card hero-card">
      <div class="hero-top">
        <div class="row" style="gap:6px">
          <span class="badge badge-accent">${p.lastOpenedAt ? '继续阅读' : '准备开读'}</span>
          <span class="badge">${PAPER_STATUS[p.status]}</span>
          ${p.category && p.category !== '未分类' ? html`<span class="badge">${p.category}</span>` : ''}
          ${p.demo ? html`<span class="badge">教学示例</span>` : ''}
        </div>
        <span class="small muted tabular">${sessionLine(p)}</span>
      </div>
      <div class="hero-main">
        <div class="hero-info">
          <h2 class="hero-title ${rawTitle ? 'is-raw-title' : ''}">
            <a href="#/read/${encodeURIComponent(p.id)}">${p.title}</a>
          </h2>
          <div class="hero-meta">
            ${meta ? html`<span>${meta}</span>` : html`<span class="muted">未补充作者与年份</span><button type="button" class="meta-fill-btn" data-edit-meta="${p.id}">${icon('pen', 12)} 补充题录</button>`}
            ${p.tags?.length ? p.tags.slice(0, 4).map(t => html`<span class="tag">${t}</span>`) : ''}
          </div>
          <div class="hero-stats">
            ${curPage ? html`<span class="hero-chip tabular">${icon('file', 13)} 当前第 ${curPage} 页</span>` : ''}
            <span class="hero-chip tabular">${icon('note', 13)} ${pNotes} 条批注</span>
            ${pQuestions ? html`<a class="hero-chip warn tabular" href="#/read/${encodeURIComponent(p.id)}/questions">${icon('question', 13)} ${pQuestions} 个待解疑问</a>` : ''}
          </div>
        </div>
        <div class="hero-cta">
          <button class="btn btn-primary hero-open-btn" data-open="${p.id}">
            <span>${p.lastOpenedAt ? '继续阅读' : '开始阅读'}</span>${icon('forward', 15)}
          </button>
          <button class="btn btn-ghost btn-sm" data-review="${p.id}">${icon('review', 14)} 论文复盘</button>
        </div>
      </div>
      <div class="hero-progress" aria-hidden="true"><i style="width:${pct}%"></i></div>
      ${queueList.length || toReview.length ? html`<div class="hero-queue">
        ${queueList.map(q => {
          const qPage = q.hasPdf && q.lastOpenedAt ? `P.${q.readerPos?.page || 1}` : PAPER_STATUS[q.status];
          const qRaw = isRawIdentifierTitle(q.title, q.fileName);
          return html`<div class="queue-row">
            <span class="queue-dot ${q.status === 'reading' ? 'reading' : ''}"></span>
            <a class="queue-title ${qRaw ? 'is-raw-title' : ''} truncate" href="#/read/${encodeURIComponent(q.id)}" title="${q.title}">${q.title}</a>
            ${!q.authors && !q.year && !q.demo ? html`<button type="button" class="meta-fill-btn" data-edit-meta="${q.id}">补充题录</button>` : html`<span class="queue-author truncate">${[q.authors, q.year].filter(Boolean).join(' · ')}</span>`}
            <span class="badge tabular">${qPage}</span>
            <button class="btn btn-sm btn-subtle" data-open="${q.id}">${q.lastOpenedAt ? '续读' : '阅读'}</button>
          </div>`;
        })}
        ${toReview.slice(0, 2).map(r => html`<div class="queue-row">
          <span class="queue-dot ok"></span>
          <a class="queue-title truncate" href="#/review/${encodeURIComponent(r.id)}">${r.title}</a>
          <span class="badge badge-ok">已读完 · 待复盘</span>
          <button class="btn btn-sm" data-review="${r.id}">写复盘</button>
        </div>`)}
      </div>` : ''}
    </section>`;
  }

  render(container, html`<div class="page desk-page">
    <header class="page-head">
      <div class="page-title-group">
        ${mobileNavButton()}
        ${sidebarExpandButton()}
        <div>
          <h1>阅读工作台</h1>
          <p>${dateline} · 本周 ${week.sessions} 次精读，${s.notes.length} 条批注沉淀${questions.length ? `，${questions.length} 个疑问待解` : ''}</p>
        </div>
      </div>
      <div class="page-actions">
        <button class="btn" data-identifier>arXiv / DOI 导入</button>
        <button class="btn btn-primary" data-import>${icon('plus', 15)} 导入 PDF</button>
      </div>
    </header>

    <div class="desk-metrics">
      <a class="metric-card" href="#/library">
        <span class="metric-label">馆藏与在读</span>
        <strong class="tabular">${activeReading.length} <small>/ ${s.papers.length} 篇</small></strong>
      </a>
      <a class="metric-card" href="#/knowledge">
        <span class="metric-label">待解疑问</span>
        <strong class="tabular ${questions.length ? 'text-warn' : ''}">${questions.length} <small>处锚点</small></strong>
      </a>
      <a class="metric-card" href="#/knowledge">
        <span class="metric-label">批注与思考</span>
        <strong class="tabular">${s.notes.length} <small>条记录</small></strong>
      </a>
      <a class="metric-card" href="#/knowledge">
        <span class="metric-label">概念与词汇</span>
        <strong class="tabular">${s.knowledge.length} <small>${due.length ? `· ${due.length} 到期` : '条积累'}</small></strong>
      </a>
    </div>

    ${!realPapers.length && s.papers.length ? html`<div class="desk-onboard">
      <div class="desk-onboard-text">
        <strong>当前展示的是内置教学示例</strong>
        <span>将你的真实 PDF 文献拖入页面，即可自动去重建档并在原文上划词高亮、写批注与提疑问。${!s.settings.ai.enabled ? html` 如需 AI 翻译解释，可在 <a href="#/settings">设置</a> 配置个人 API Key。` : ''}</span>
      </div>
      <button class="btn btn-sm" data-import>选择本地 PDF</button>
    </div>` : ''}

    ${renderHero(heroPaper)}

    <div class="grid-2 desk-panels">
      <section class="card desk-panel">
        <div class="panel-head">
          <h2>待解疑问 ${questions.length ? html`<span class="badge badge-warn">${questions.length}</span>` : ''}</h2>
          <a href="#/knowledge" class="small">全部沉淀 →</a>
        </div>
        ${questions.length ? html`<div class="stream-list">${questions.slice(0, 6).map(q => html`
          <a class="stream-item" href="${q.href}" data-jump-href="${q.href}">
            <div class="stream-item-top">
              <span class="badge badge-warn">疑问</span>
              <span class="stream-paper truncate">${q.paperTitle}</span>
              ${q.page ? html`<span class="page-pill">P.${q.page}</span>` : ''}
              <span class="stream-time">${relTime(q.at)}</span>
            </div>
            <div class="stream-text clamp-2">${q.text}</div>
            ${q.quote ? html`<div class="stream-quote hl-bar-${highlightColorMeta(q.color).id} clamp-1">${q.quote}</div>` : ''}
          </a>
        `)}</div>` : html`<div class="empty-inline">
          <span>暂无未解决疑问。阅读 PDF 时选中困惑处点「提疑问」，可在此跨论文汇总并一键跳回原文位置。</span>
        </div>`}
      </section>

      <section class="card desk-panel">
        <div class="panel-head">
          <h2>近期笔记与复盘 ${due.length ? html`<span class="badge badge-warn">${due.length} 待复习</span>` : ''}</h2>
          <a href="#/knowledge" class="small">知识库 →</a>
        </div>
        ${due.length ? html`<div class="due-box">
          ${due.slice(0, 3).map(k => html`<div class="item" data-k="${k.id}">
            <div class="item-main">
              <div class="item-title">${kindBadge(k.kind)} ${k.term}${k.kind === 'word' && k.phonetic ? html` <span class="muted small">/${k.phonetic}/</span>` : ''}</div>
              <div class="item-meta">${reviewPrompt(k)} · ${paperTitle(k.paperId)}</div>
              <div class="reveal" hidden>
                <div>${k.meaning || '（未填释义）'}</div>
                ${k.note ? html`<div class="small muted" style="margin-top:3px">理解：${k.note}</div>` : ''}
              </div>
            </div>
            <div class="item-actions">
              <button class="btn btn-sm" data-reveal>看答案</button>
              <button class="btn btn-sm btn-primary" data-recall="${k.id}" data-ok="1" hidden>记得</button>
              <button class="btn btn-sm" data-recall="${k.id}" data-ok="0" hidden>重排</button>
            </div>
          </div>`)}
        </div>` : ''}

        ${reflections.length ? html`<div class="stream-list">${reflections.slice(0, due.length ? 3 : 6).map(item => html`
          <a class="stream-item" href="${item.href}">
            <div class="stream-item-top">
              <span class="badge ${item.kind === 'review' ? 'badge-accent' : ''}">${item.kind === 'review' ? '复盘' : '笔记'}</span>
              <span class="stream-paper truncate">${item.paperTitle}</span>
              ${item.page ? html`<span class="page-pill">P.${item.page}</span>` : ''}
              <span class="stream-time">${relTime(item.at)}</span>
            </div>
            <div class="stream-text clamp-2">${item.text}</div>
            ${item.quote ? html`<div class="stream-quote hl-bar-${highlightColorMeta(item.color).id} clamp-1">${item.quote}</div>` : ''}
          </a>
        `)}</div>` : (!due.length ? html`<div class="empty-inline">
          <span>还没有手写笔记或复盘记录${upcoming.length ? `（未来 7 天有 ${upcoming.length} 条词条待复习）` : ''}。在阅读器按 <kbd class="kbd">B</kbd> 随时记下想法。</span>
        </div>` : '')}
      </section>
    </div>

    <section class="card rhythm-card">
      <div class="rhythm-head">
        <div>
          <h2>阅读节律 · 最近 26 周</h2>
          <span class="small muted tabular">${heat.activeDays} 个活跃日 · 记录批注、提问与复盘频次</span>
        </div>
        <div class="heat-legend" aria-hidden="true">
          <span>少</span><i class="l0"></i><i class="l1"></i><i class="l2"></i><i class="l3"></i><i class="l4"></i><span>多</span>
        </div>
      </div>
      <div class="heat-wrap">
        <div class="heat">${heat.cells.map(c => html`<i class="l${c.level} ${c.future ? 'future' : ''}" title="${c.key} · ${c.count} 次记录"></i>`)}</div>
      </div>
    </section>
  </div>`);

  mountEvents.on(container, 'click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.hasAttribute('data-identifier')) importByIdentifierModal(() => { if (events === mountEvents) show(container); });
    if (b.dataset.import !== undefined) $('#fileInput').click();
    if (b.dataset.editMeta) editPaperModal(b.dataset.editMeta, () => { if (events === mountEvents) show(container); });
    if (b.dataset.open) location.hash = '#/read/' + encodeURIComponent(b.dataset.open);
    if (b.dataset.review) location.hash = '#/review/' + encodeURIComponent(b.dataset.review);
    if (b.dataset.reveal !== undefined) {
      const item = b.closest('.item');
      item.querySelector('.reveal').hidden = false;
      b.hidden = true;
      $$('[data-recall]', item).forEach(x => x.hidden = false);
    }
    if (b.dataset.recall) {
      const idx = store.state.knowledge.findIndex(k => k.id === b.dataset.recall);
      if (idx === -1) return;
      store.state.knowledge[idx] = applyRecall(store.state.knowledge[idx], b.dataset.ok === '1');
      store.save();
      if (events === mountEvents) show(container);
    }
  });
}
