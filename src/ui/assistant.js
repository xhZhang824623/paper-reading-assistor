import { createNotesPanel } from './notes-panel.js';
import { listeners } from './controls.js';
import { icon } from './icons.js';
// Assistant panel: notes, structured paper review drawer, AI discussion thread, and paper concepts/vocab.
import { store, reviewFor } from '../state/store.js';
import { newEvent, ACTION_NAMES, FEEDBACK, PAPER_STATUS } from '../state/schema.js';
import { KINDS, KIND_LABELS, STATUS_LABELS, extractDefinition, parseGlossary, conceptTerm, findByTerm, isSingleWordTerm } from '../domain/knowledge.js';
import { addToVocab } from '../domain/vocab.js';
import { aiReady, streamAnswer } from '../ai/adapter.js';
import { userPrompt, translatorPrompt, imagePrompt, PAGE_IMAGES_NOTE, isShortPhrase } from '../ai/prompts.js';
import { dbPutThumb, dbGetThumb } from '../state/db.js';
import { demoAnswer } from '../data/demo-paper.js';
import { $, $$, html, render, markdownLite, fmtTime, fmtDateTime, toast, confirmDialog, debounce, download } from './dom.js';
import { diagramMarkup, initDiagram } from './diagram.js';
import { renderDiagrams } from './mermaid.js';
import { renderSvgFigures } from './figures.js';
import { renderMath } from './math.js';
import { anchorLabel } from '../domain/anchors.js';
import { editKnowledgeModal, explanationModal, glossaryModal, kindBadge } from './knowledge.js';
import { touchSession, activeSession } from '../domain/session.js';
import { paperEvidence } from '../domain/review.js';
import { reviewMarkdown, fileSafe } from '../domain/export.js';
import {
  QUOTA_WARNING,
  stageReviewDraftField,
  markReviewDraftInFlight,
  acknowledgeReviewDraft,
  clearUnprotectedReviewDraft,
  hasUnprotectedReviewDrafts,
  getReviewDraftConflicts,
  formatReviewDraftConflicts,
  dismissReviewDraftConflicts,
  createImmediateSingleFlightCommitter,
  registerReviewEditorFlusher,
} from './review-draft.js';

const AI_ACTIONS = ['translate', 'explain', 'summarize', 'ask'];

export function mountAssistant(root, ctx) {
  const state = {
    tab: 'notes',
    askContext: null,
    askScope: 'page',
    parent: null,
    image: null,
    controllers: new Map(),
    destroyed: false,
  };
  let reviewAutosave = null;
  let reviewAutosaveDispose = null;
  const lifeEvents = listeners();
  // Flush pending edits without releasing the debounced function while inputs remain mounted (fixes S1 & G1).
  const flushPendingReview = () => { reviewAutosave?.flush?.(); };
  // Flush AND release the debounced function only when unmounting or replacing the review inputs.
  const destroyReviewAutosave = () => {
    reviewAutosave?.flush?.();
    reviewAutosaveDispose?.();
    reviewAutosaveDispose = null;
    reviewAutosave = null;
  };
  lifeEvents.on(window, 'pagehide', flushPendingReview);
  lifeEvents.on(window, 'beforeunload', e => {
    flushPendingReview();
    if (hasUnprotectedReviewDrafts()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  lifeEvents.on(document, 'visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingReview();
  });
  const paper = () => ctx.paper;
  const canUsePageScope = () => !!(ctx.getCurrentPageContext && (!ctx.hasPageScope || ctx.hasPageScope()));

  function shell() {
    render(root, html`
      <div class="assistant-tabs">
        <button data-tab="notes">批注 <em id="cntNotes"></em></button>
        <button data-tab="review">复盘 <em id="cntReview"></em></button>
        <button data-tab="thread">讨论 <em id="cntThread"></em></button>
        <button data-tab="knowledge">术语 <em id="cntK"></em></button>
        <button class="icon-btn" data-close title="收起侧栏" aria-label="收起侧栏">${icon('close', 15)}</button>
      </div>
      <div class="assistant-body" id="assistantBody"></div>
      <div class="assistant-foot">
        <div class="ask-attach" id="askAttach" hidden></div>
        <textarea id="askBox" placeholder="提问，或针对上一条回答追问…（Enter 发送，Shift+Enter 换行）" rows="2"></textarea>
        <div class="row ask-foot-bar">
          <span class="seg ask-scope" id="askScope" hidden role="group" aria-label="提问范围">
            <button type="button" data-scope="page" class="active" title="只发送当前阅读页及前后各 1 页，响应快、省额度">当前页</button>
            <button type="button" data-scope="full" title="把整篇论文全文发给模型">全文</button>
          </span>
          <span class="ctx" id="askCtx"></span>
          <button class="btn btn-sm btn-ghost" id="askClear" hidden>清除</button>
          <button class="btn btn-sm" id="askSummary" title="把整篇论文发给模型，生成全文概要">总结全文</button>
          <button class="btn btn-sm btn-primary" id="askSend">发送</button>
        </div>
      </div>`);
    $$('[data-tab]', root).forEach(b => b.onclick = () => setTab(b.dataset.tab));
    $('[data-close]', root).onclick = () => ctx.onToggle && ctx.onToggle(false);
    const box = $('#askBox', root);
    box.onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } };
    $('#askSend', root).onclick = send;
    $('#askClear', root).onclick = () => { state.askContext = null; state.parent = null; ctx.clearSelection?.(); updateAskCtx(); };
    $('#askScope', root).addEventListener('click', e => {
      const b = e.target.closest('[data-scope]');
      if (!b) return;
      state.askScope = b.dataset.scope === 'full' ? 'full' : 'page';
      updateAskCtx();
    });
    $('#askAttach', root).addEventListener('click', e => {
      const b = e.target.closest('[data-img]');
      if (!b) return;
      if (b.dataset.img === 'clear') { state.image = null; updateAskCtx(); return; }
      sendImage(b.dataset.img, '');
    });
    $('#askSummary', root).onclick = () => runAction('summarize', null);
    $('#assistantBody', root).addEventListener('click', onBodyClick);
  }

  function setTab(tab) {
    if (state.tab === 'review' && tab !== 'review') destroyReviewAutosave();
    state.tab = tab;
    $('.assistant-foot', root).hidden = tab !== 'thread';
    $$('[data-tab]', root).forEach(b => {
      b.classList.toggle('active', b.dataset.tab === tab);
      b.setAttribute('aria-pressed', String(b.dataset.tab === tab));
    });
    const labels = { notes: '批注', review: '复盘', thread: '讨论', knowledge: '术语' };
    if ($('#assistantRail span')) $('#assistantRail span').textContent = labels[tab] || '批注';
    refresh();
  }

  function counts() {
    const id = paper().id;
    $('#cntThread', root).textContent = store.state.events.filter(e => e.paperId === id && AI_ACTIONS.includes(e.action)).length || '';
    $('#cntNotes', root).textContent = store.state.notes.filter(n => n.paperId === id).length || '';
    $('#cntK', root).textContent = store.state.knowledge.filter(k => k.paperId === id).length || '';
    const r = store.state.reviews?.[id];
    const hasRev = !!(r && (r.human?.summary || r.human?.takeaways || r.human?.gaps || r.savedAt));
    const revEl = $('#cntReview', root);
    if (revEl) revEl.textContent = paper().status === 'reviewed' ? '✓' : hasRev ? '•' : '';
  }

  function refresh() {
    if (state.destroyed) return;
    counts();
    const body = $('#assistantBody', root);
    if (state.tab !== 'review') destroyReviewAutosave();
    if (state.tab === 'thread') renderThread(body);
    else if (state.tab === 'notes') panel.show();
    else if (state.tab === 'review') renderReviewDrawer(body);
    else renderKnowledge(body);
    if (ctx.onRefresh) { try { ctx.onRefresh(); } catch (err) { console.warn(err); } }
  }

  function renderReviewDrawer(body) {
    destroyReviewAutosave();
    const p = paper();
    const r = reviewFor(p.id);
    const ev = paperEvidence(store.state, p.id);
    const openQ = ev.questions.filter(q => !q.resolved).length + ev.unclear.length;
    const draftConflicts = getReviewDraftConflicts(p.id);

    render(body, html`<div class="drawer-review">
      <div class="drawer-review-head">
        <div class="row" style="gap:6px">
          <span class="badge ${p.status === 'reviewed' ? 'badge-ok' : 'badge-accent'}">${PAPER_STATUS[p.status]}</span>
          <span class="small muted tabular">高亮 ${ev.highlights.length} · 笔记 ${ev.comments.length}${openQ ? ` · 待解 ${openQ}` : ''}</span>
        </div>
        <a class="btn btn-ghost btn-sm" href="#/review/${encodeURIComponent(p.id)}" title="打开全屏复盘与 AI 草稿页">完整页 ${icon('external', 12)}</a>
      </div>
      <div class="autosave" id="drawerAutosave">${draftConflicts ? '检测到另一标签页已更新此复盘，已保留最新落盘内容' : r.draftAt ? '草稿自动保存于 ' + fmtDateTime(r.draftAt) : '边读边记，输入后自动保存'}</div>
      ${draftConflicts ? html`<div class="note-banner" id="drawerDraftConflict">
        <div class="row-between" style="gap:8px">
          <span class="small">未覆盖其他标签页的保存，你的未合并本机草稿如下：</span>
          <button type="button" class="btn btn-sm btn-ghost" data-dismiss-draft-conflict>忽略草稿</button>
        </div>
        <div class="small muted" style="margin-top:4px;white-space:pre-wrap">${formatReviewDraftConflicts(draftConflicts)}</div>
      </div>` : ''}
      <div class="field">
        <label for="drSummary">核心总结（问题 / 方法 / 证据 / 局限）</label>
        <textarea id="drSummary" rows="4" placeholder="这篇论文解决什么问题？核心方法与关键实验证据是什么？">${r.human.summary}</textarea>
      </div>
      <div class="field">
        <label for="drTakeaways">研究收获（与我课题的关联）</label>
        <textarea id="drTakeaways" rows="3" placeholder="可借鉴的模块、baseline 对比或值得深挖的引文…">${r.human.takeaways}</textarea>
      </div>
      <div class="field">
        <label for="drGaps">待解空白（尚未看透之处）</label>
        <textarea id="drGaps" rows="3" placeholder="仍不确定的假设、公式推导或下次重读重点…">${r.human.gaps}</textarea>
      </div>
      <div class="drawer-review-actions">
        <button type="button" class="btn btn-sm" data-drawer-export>导出 MD</button>
        <button type="button" class="btn btn-sm btn-primary" data-drawer-reviewed>${p.status === 'reviewed' ? '已标记复盘 ✓' : '标记为已复盘'}</button>
      </div>
    </div>`);

    const inputs = { summary: $('#drSummary', body), takeaways: $('#drTakeaways', body), gaps: $('#drGaps', body) };
    const shown = Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.value]));
    const committed = { ...shown };
    const dirty = new Set();
    const hint = $('#drawerAutosave', body);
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
      const rev = ++seq;
      const tokenSnap = latestUnprotectedToken;
      markReviewDraftInFlight(p.id, savedFields);
      const res = store.save({ paperId: p.id, before });
      counts();
      if (!res.ok) {
        if (rev === seq && hint?.isConnected) hint.textContent = '保存未确认，请先复制内容';
        return null;
      }
      return res.durable.then(() => {
        Object.assign(committed, savedFields);
        acknowledgeReviewDraft(p.id, savedFields, tokenSnap);
        if (rev === seq && hint?.isConnected) hint.textContent = '草稿已存本机 · ' + fmtDateTime(at);
      }, () => {
        if (rev === seq && hint?.isConnected) hint.textContent = '保存失败，请检查存储状态';
      });
    };

    const debouncedSave = debounce(() => { commitNow(); }, 650);
    const immediateSave = createImmediateSingleFlightCommitter(commitNow);
    const flushSyncAll = () => { debouncedSave.cancel(); immediateSave.flushSync(); };
    reviewAutosave = { flush: flushSyncAll };
    const unregisterGlobal = registerReviewEditorFlusher(flushSyncAll);
    reviewAutosaveDispose = () => { debouncedSave.cancel(); unregisterGlobal(); immediateSave.dispose(); };

    for (const [key, node] of Object.entries(inputs)) {
      node.oninput = () => {
        seq++;
        dirty.add(key);
        const validPaperIds = new Set(store.state.papers.map(x => x.id));
        const draftRes = stageReviewDraftField(p.id, key, node.value, committed[key], { validPaperIds });
        if (!draftRes.saved) {
          latestUnprotectedToken = Math.max(latestUnprotectedToken, draftRes.unprotectedToken || 0);
          if (hint) hint.textContent = QUOTA_WARNING;
          debouncedSave.cancel();
          immediateSave.triggerImmediate();
        } else {
          if (hint) hint.textContent = '正在自动保存…';
          debouncedSave();
        }
        const conflictEl = $('#drawerDraftConflict', body);
        if (conflictEl && !getReviewDraftConflicts(p.id)) conflictEl.remove();
      };
    }
  }

  // Bring a thread card or note card into view and flash it (used by the markers on the PDF).
  function reveal(tab, selector) {
    if (ctx.onToggle) ctx.onToggle(true);
    setTab(tab);
    const el = root.querySelector(selector);
    if (!el) return false;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1600);
    return true;
  }

  function renderThread(body) {
    const id = paper().id;
    const events = store.state.events.filter(e => e.paperId === id && AI_ACTIONS.includes(e.action));
    if (!events.length) {
      const p = paper();
      render(body, html`<div class="empty" style="margin-top:8px">${p.demo ? '选中一段原文，试试「解释」。示例论文使用预置回答。' : p.noAI ? '这篇论文已设为不发送给 AI。可以高亮和记笔记。' : aiReady(store.state.settings) ? '选中原文后点翻译、解释，或在下面提问。' : html`AI 还没配置。<a href="#/settings">去设置</a>填入 API Key 后，这里会显示真实回答。现在仍可高亮和记笔记。`}</div>`);
      return;
    }
    render(body, events.slice(-40).map(card));
    $$('[data-shift-diagram]', body).forEach(initDiagram);
    loadThumbs(body);
    body.scrollTop = body.scrollHeight;
    renderMath(body);
    renderSvgFigures(body);
    renderDiagrams(body).then(() => { body.scrollTop = body.scrollHeight; });
  }

  const thumbUrls = new Map();
  async function loadThumbs(body) {
    for (const img of $$('img[data-thumb]', body)) {
      const id = img.dataset.thumb;
      if (thumbUrls.has(id)) { img.src = thumbUrls.get(id); continue; }
      try { const blob = await dbGetThumb(id); if (blob) { const url = URL.createObjectURL(blob); thumbUrls.set(id, url); img.src = url; } else img.closest('.answer-thumb-wrap').querySelector('img').remove(); } catch { /* no thumbnail */ }
    }
  }

  function fmtChars(n) {
    if (!n) return '0 字符';
    return n < 1000 ? n + ' 字符' : '约 ' + (n / 1000).toFixed(1).replace(/\.0$/, '') + ' 千字符';
  }

  function card(e) {
    const statusBadge = e.status === 'demo' ? html`<span class="badge">示例回答</span>` : e.status === 'unavailable' ? html`<span class="badge badge-warn">未调用 AI</span>` : e.status === 'error' ? html`<span class="badge badge-danger">失败</span>` : e.status === 'streaming' ? html`<span class="badge badge-accent">生成中</span>` : e.model ? html`<span class="badge">${e.model.replace('claude-', '')}</span>` : '';
    const answered = ['done', 'demo'].includes(e.status);
    const scopeLabel = e.scope === 'page' ? '当前页范围' : '整篇论文';
    return html`<article class="answer ${e.status}" data-event="${e.id}">
      <div class="answer-head"><span class="badge badge-accent">${ACTION_NAMES[e.action]}</span>${statusBadge}<span>${fmtTime(e.at)}${e.latencyMs ? ' · ' + (e.latencyMs / 1000).toFixed(1) + 's' : ''}</span><span class="spacer"></span><button class="icon-btn" data-del="${e.id}" title="删除这条记录" aria-label="删除">×</button></div>
      ${answered ? html`<div class="feedback">${['unclear', 'understood', 'review'].map(f => html`<button data-fb="${f}" data-event="${e.id}" class="${e.feedback === f ? 'active ' + f : ''}">${FEEDBACK[f]}</button>`)}</div>` : ''}
      ${e.hasImage && e.scope === 'image' ? html`<div class="answer-thumb-wrap"><img class="answer-thumb" data-thumb="${e.id}" alt="框选区域" title="点击回到原文位置" data-jump="${e.id}"><div class="small muted">第 ${e.anchor ? e.anchor.page : '?'} 页的框选区域截图已发送</div></div>` : ''}
      ${e.quote ? html`<div class="answer-quote collapsed" title="点击展开">${e.quote}</div>` : e.docChars ? html`<div class="answer-quote">${scopeLabel} · ${e.docSource || '全文'} · ${fmtChars(e.docChars)}${e.imagePages ? ' + ' + e.imagePages + ' 页截图' : ''}已发送</div>` : ''}
      ${e.action === 'ask' && e.question ? html`<div class="answer-q">${e.question}</div>` : ''}
      <div class="answer-body md ${e.status === 'unavailable' ? 'unavailable' : ''} ${e.status === 'streaming' ? 'streaming-dot' : ''}">${e.status === 'unavailable' ? e.error : e.status === 'error' ? html`<span class="muted">${e.error || '请求失败'}</span>${e.response ? markdownLite(e.response) : ''}` : markdownLite(e.response)}</div>
      ${e.status === 'demo' && ['explain', 'ask'].includes(e.action) ? html`<details class="block" style="margin-top:8px"><summary>互动图解 · Domain shift</summary>${diagramMarkup()}</details>` : ''}
      <div class="answer-tools">
        ${e.status === 'streaming' ? html`<button class="btn btn-sm" data-stop="${e.id}">停止</button>` : ''}
        ${e.status === 'error' ? html`<button class="btn btn-sm" data-retry="${e.id}">重试</button>` : ''}
        ${answered && e.truncated ? html`<button class="btn btn-sm btn-primary" data-continue="${e.id}">继续生成</button>` : ''}
        ${answered ? html`${saveButton(e)}<button class="btn btn-sm" data-follow="${e.id}">追问</button>` : ''}
        ${e.anchor ? html`<button class="btn btn-sm btn-ghost" data-jump="${e.id}">回到原文 · ${anchorLabel(e.anchor)}</button>` : ''}
      </div>
    </article>`;
  }

  function saveButton(e) {
    if (e.action === 'translate') {
      const t = (e.quote || '').replace(/\s+/g, ' ').trim();
      if (!t || !isShortPhrase(t)) return '';
      if (findByTerm(store.state, t, ['word', 'phrase'])) return html`<button class="btn btn-sm" disabled>已在生词本</button>`;
      return html`<button class="btn btn-sm" data-vocab="${e.id}">${isSingleWordTerm(t) ? '加入生词本' : '存为表达'}</button>`;
    }
    if (e.action === 'summarize' && !e.quote) {
      const n = parseGlossary(e.response).length;
      return n ? html`<button class="btn btn-sm" data-glossary="${e.id}">导入术语表 · ${n}</button>` : '';
    }
    return html`<button class="btn btn-sm" data-concept="${e.id}">存为概念</button>`;
  }

  function renderKnowledge(body) {
    const s = store.state;
    const items = s.knowledge.filter(k => k.paperId === paper().id);
    const groups = KINDS.map(kind => ({ kind, items: items.filter(k => k.kind === kind).slice().reverse() })).filter(g => g.items.length);
    const glossaryEv = s.events.filter(e => e.paperId === paper().id && e.action === 'summarize' && !e.quote && ['done', 'demo'].includes(e.status) && parseGlossary(e.response).length).pop();
    const row = k => {
      const ev = k.sourceEventId ? s.events.find(e => e.id === k.sourceEventId) : null;
      const ctxAnchor = k.contexts?.find(c => c.paperId === paper().id && c.anchor)?.anchor || null;
      const page = (k.contexts && k.contexts[0] && k.contexts[0].page) || ctxAnchor?.page || (ev && ev.anchor && ev.anchor.page) || null;
      const exact = !!((ev && ev.anchor) || ctxAnchor);
      return html`<div class="k-row" data-k="${k.id}">
        <div class="k-row-main">
          <div class="k-row-title"><b>${k.term}</b>${k.kind === 'word' && k.phonetic ? html`<span class="muted small">/${k.phonetic}/</span>` : ''}<span class="k-dot ${k.status}" title="${STATUS_LABELS[k.status]}"></span></div>
          ${k.meaning ? html`<div class="k-row-def clamp-2">${k.meaning}</div>` : html`<div class="k-row-def muted">还没写${k.kind === 'concept' ? '定义' : '释义'}</div>`}
          ${k.note ? html`<div class="k-row-note clamp-2">${k.note}</div>` : ''}
          ${k.kind === 'phrase' && k.example ? html`<div class="k-row-note clamp-2">例：${k.example}</div>` : ''}
        </div>
        <div class="k-row-actions">
          ${ev && ev.response ? html`<button class="k-link" data-show-k="${k.id}" title="查看它来自哪条回答">解释</button>` : ''}
          ${exact || page ? html`<button class="k-link" data-jump-k="${k.id}" title="${exact ? '回到原文精确位置' : `跳至第 ${page} 页`}">${exact ? `原文${page ? ' · ' + page : ''}` : `第 ${page} 页`}</button>` : ''}
          <button class="icon-btn" data-edit-k="${k.id}" title="编辑" aria-label="编辑">${icon('pen', 13)}</button>
        </div></div>`;
    };
    render(body, html`<div class="row-between" style="margin-bottom:10px"><span class="small muted">${items.length ? KINDS.filter(x => items.some(k => k.kind === x)).map(x => `${KIND_LABELS[x]} ${items.filter(k => k.kind === x).length}`).join(' · ') : '本篇还没有术语条目'}</span><span class="row" style="gap:4px">${glossaryEv ? html`<button class="btn btn-sm btn-ghost" data-glossary="${glossaryEv.id}" title="把导读回答里的术语表批量存为概念">导入术语表</button>` : ''}<button class="btn btn-sm" data-add-k>＋ 添加</button></span></div>
      ${groups.length ? groups.map(g => html`<section class="k-group"><h4 class="k-group-head">${kindBadge(g.kind)}<span class="muted small">${g.items.length}</span></h4>${g.items.map(row)}</section>`) : html`<div class="empty">还没有概念或词汇条目。<br><span class="small">解释后点「存为概念」；查词后点「加入生词本」；选中好句点「存表达」。</span></div>`}`);
  }

  async function onBodyClick(e) {
    const thumbImg = e.target.closest('img[data-jump]');
    if (thumbImg) { const ev = store.state.events.find(x => x.id === thumbImg.dataset.jump); if (ev && ctx.onJump) ctx.onJump(ev.anchor, ev.quote); return; }
    const q = e.target.closest('.answer-quote');
    if (q) { q.classList.toggle('collapsed'); return; }
    const b = e.target.closest('button');
    if (!b) return;
    const s = store.state;
    if ('dismissDraftConflict' in b.dataset) {
      dismissReviewDraftConflicts(paper().id);
      $('#drawerDraftConflict', root)?.remove();
      return;
    }
    if ('drawerExport' in b.dataset) {
      flushPendingReview();
      const p = paper();
      download(reviewMarkdown(s, p.id), fileSafe(p.title) + '.md', 'text/markdown');
      return;
    }
    if ('drawerReviewed' in b.dataset) {
      flushPendingReview();
      const p = paper();
      const r = reviewFor(p.id);
      r.savedAt = new Date().toISOString();
      p.status = 'reviewed';
      s.events.push(newEvent({ paperId: p.id, action: 'review_saved', scope: 'paper', response: '标记为已复盘' }));
      const res = store.save();
      if (res.ok) res.durable.then(() => toast('已标记为已复盘', { type: 'ok' })).catch(() => {});
      if ($('#rTitle small')) {
        $('#rTitle small').textContent = `${PAPER_STATUS[p.status]}${p.demo ? ' · 教学示例' : ''}${p.noAI ? ' · 不发 AI' : ''}`;
      }
      refresh();
      return;
    }
    if (b.dataset.fb) {
      const ev = s.events.find(x => x.id === b.dataset.event);
      if (!ev) return;
      ev.feedback = ev.feedback === b.dataset.fb ? 'none' : b.dataset.fb;
      ev.feedbackAt = new Date().toISOString();
      store.save();
      refresh();
      if (ev.feedback === 'review' && !s.knowledge.some(k => k.sourceEventId === ev.id)) saveConcept(ev);
    }
    if (b.dataset.concept) { const ev = s.events.find(x => x.id === b.dataset.concept); if (ev) saveConcept(ev); }
    if (b.dataset.vocab) {
      const ev = s.events.find(x => x.id === b.dataset.vocab);
      if (!ev) return;
      const term = ev.quote.replace(/\s+/g, ' ').trim();
      const meaning = (ev.response || '').replace(/\*\*/g, '').split('\n')[0].replace(/^本句中的意思[：:]\s*/, '').slice(0, 200);
      if (isSingleWordTerm(term)) {
        const r = addToVocab(s, { term, meaning, paperId: ev.paperId, sentence: '', page: ev.anchor && ev.anchor.page, sourceEventId: ev.id });
        store.save(); refresh(); toast(r.created ? `「${term}」已加入生词本` : '已在生词本', { type: 'ok' });
      } else editKnowledgeModal(null, refresh, { kind: 'phrase', paperId: ev.paperId, term, meaning, sourceQuote: ev.quote, sourceEventId: ev.id });
    }
    if (b.dataset.glossary) { const ev = s.events.find(x => x.id === b.dataset.glossary); if (ev) glossaryModal(ev, refresh); }
    if (b.dataset.showK) {
      const k = s.knowledge.find(x => x.id === b.dataset.showK);
      const ev = k && s.events.find(x => x.id === k.sourceEventId);
      if (!k || !ev) return;
      const shown = s.events.filter(x => x.paperId === paper().id && AI_ACTIONS.includes(x.action)).slice(-40).some(x => x.id === ev.id);
      if (!shown || !reveal('thread', `[data-event="${ev.id}"]`)) explanationModal(k, ev);
    }
    if (b.dataset.jumpK) {
      const k = s.knowledge.find(x => x.id === b.dataset.jumpK);
      const ev = k && s.events.find(x => x.id === k.sourceEventId);
      const ctxAnchor = k && k.contexts?.find(c => c.paperId === paper().id && c.anchor)?.anchor;
      const page = k && k.contexts && k.contexts[0] && k.contexts[0].page;
      if (ev && ev.anchor && ctx.onJump) ctx.onJump(ev.anchor, ev.quote);
      else if (ctxAnchor && ctx.onJump) ctx.onJump(ctxAnchor, k.term);
      else if (page && ctx.onJump) ctx.onJump({ kind: 'pdf', page, rects: [] }, k.term);
    }
    if (b.dataset.continue) {
      const ev = s.events.find(x => x.id === b.dataset.continue);
      if (ev) runAction('ask', null, { question: '继续', parentId: ev.id, continuation: true });
    }
    if (b.dataset.follow) {
      const ev = s.events.find(x => x.id === b.dataset.follow);
      if (ev) { state.parent = ev; state.askContext = ev.quote ? { quote: ev.quote, anchor: ev.anchor, context: '' } : null; updateAskCtx(); $('#askBox', root).focus(); }
    }
    if (b.dataset.jump) { const ev = s.events.find(x => x.id === b.dataset.jump); if (ev && ctx.onJump) ctx.onJump(ev.anchor, ev.quote); }
    if (b.dataset.stop) { const c = state.controllers.get(b.dataset.stop); if (c) c.abort(); }
    if (b.dataset.retry) {
      const ev = s.events.find(x => x.id === b.dataset.retry);
      if (ev) {
        const selection = ev.quote ? { quote: ev.quote, anchor: ev.anchor, context: ev.selectionContext || '' } : null;
        const retryScope = ev.scope === 'page' ? 'page' : selection ? 'selection' : 'paper';
        s.events = s.events.filter(x => x.id !== ev.id);
        runAction(ev.action, selection, {
          question: ev.question, parentId: ev.parentId, retryScope,
          retryPage: retryScope === 'page' ? ev.anchor?.page : null,
          continuation: !!ev.continuation,
        });
      }
    }
    if (b.dataset.del) {
      if (await confirmDialog({ title: '删除这条记录？', message: '回答和你的反馈都会删除。', confirmText: '删除', danger: true })) { s.events = s.events.filter(x => x.id !== b.dataset.del); store.save(); refresh(); }
    }
    if (b.dataset.addK !== undefined) editKnowledgeModal(null, () => { if (!state.destroyed) refresh(); }, { paperId: paper().id });
    if (b.dataset.editK) editKnowledgeModal(b.dataset.editK, () => { if (!state.destroyed) refresh(); });
  }

  function saveConcept(ev) {
    editKnowledgeModal(null, () => { if (!state.destroyed) refresh(); }, { kind: 'concept', paperId: ev.paperId, term: conceptTerm(ev), meaning: extractDefinition(ev.response), sourceEventId: ev.id, sourceQuote: ev.quote || '' });
  }

  function updateAskCtx() {
    const el = $('#askCtx', root);
    const clear = $('#askClear', root);
    const att = $('#askAttach', root);
    const box = $('#askBox', root);
    const scopeEl = $('#askScope', root);
    if (!el || !box) return;
    const blocked = paper().noAI || (!paper().demo && !aiReady(store.state.settings));
    for (const button of [$('#askSend', root), $('#askSummary', root)]) {
      button.disabled = blocked;
      if (blocked) button.title = paper().noAI ? '本文已关闭 AI' : '请先在设置中配置 AI';
    }

    if (state.image) {
      if (scopeEl) scopeEl.hidden = true;
      att.hidden = false;
      render(att, html`<img src="${state.image.thumb || state.image.dataUrl}" alt="截图"><div class="ask-attach-main"><div class="small"><b>第 ${state.image.page} 页的截图</b> · 会和本页文字一起发给模型</div><div class="row" style="margin-top:4px"><button class="btn btn-sm btn-primary" data-img="explain">解释这张图</button><button class="btn btn-sm" data-img="translate">翻译图中文字</button><span class="small muted">或在下面输入问题</span></div></div><button class="icon-btn" data-img="clear" title="移除截图" aria-label="移除截图">×</button>`);
      box.placeholder = '针对这块截图提问…（Enter 发送）';
      el.textContent = '截图提问：问题会针对上面的截图';
      clear.hidden = true;
      return;
    }
    att.hidden = true;
    att.innerHTML = '';
    box.placeholder = '提问，或针对上一条回答追问…（Enter 发送，Shift+Enter 换行）';

    const activeSel = state.askContext || (!state.parent && ctx.getSelection?.());
    scopeEl.hidden = !!activeSel?.quote || !canUsePageScope();
    for (const button of $$('[data-scope]', scopeEl)) {
      const active = button.dataset.scope === state.askScope;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    clear.hidden = !state.parent && !activeSel?.quote;
    if (state.parent) {
      el.textContent = '追问：' + (state.parent.question || state.parent.quote || ACTION_NAMES[state.parent.action]).slice(0, 60);
    } else if (activeSel?.quote) {
      el.textContent = '选区：' + activeSel.quote.slice(0, 60);
    } else if (!scopeEl.hidden) {
      const curPage = ctx.getCurrentPage?.();
      el.textContent = state.askScope === 'page'
        ? (curPage ? `第 ${curPage} 页（±1 页）` : '仅发当前页（±1 页）')
        : '发送整篇论文全文';
    } else {
      el.textContent = '没有选区：会把整篇论文发给模型，按全文提问';
    }
  }

  function sendImage(mode, question) {
    const im = state.image;
    if (!im) return;
    state.image = null; state.parent = null; updateAskCtx();
    runAction(mode === 'translate' ? 'translate' : mode === 'ask' ? 'ask' : 'explain', null, { images: [im.dataUrl], imageAnchor: im.anchor, imageMode: mode, question, pageText: im.pageText, thumb: im.thumb });
  }

  function attachImage(im) {
    setTab('thread');
    state.image = im; state.parent = null; state.askContext = null;
    if (ctx.onToggle) ctx.onToggle(true);
    updateAskCtx();
    $('#askBox', root).focus();
  }

  function send() {
    if ($('#askSend', root).disabled) { toast($('#askSend', root).title); return; }
    const box = $('#askBox', root);
    const question = box.value.trim();
    if (!question) return;
    if (state.image) { box.value = ''; sendImage('ask', question); return; }
    const sel = state.askContext || (!state.parent && ctx.getSelection?.());
    runAction('ask', sel, { question, parentId: state.parent ? state.parent.id : null });
    box.value = '';
    state.parent = null; state.askContext = null;
    updateAskCtx();
  }

  // Runs translate / explain / summarize / ask. sel = {quote, anchor, context} or null.
  async function runAction(action, sel, { question = '', parentId = null, onUpdate = null, continuation = false, images = [], imageAnchor = null, imageMode = null, pageText = '', thumb = null, retryPage = null, retryScope = null } = {}) {
    const p = paper();
    const s = store.state;
    const session = activeSession(s, p.id);
    const usePageScope = !images.length && !(sel && sel.quote) && action === 'ask' && (retryScope ? retryScope === 'page' : state.askScope === 'page' && canUsePageScope());
    const initialScope = images.length && imageAnchor ? 'image' : sel && sel.quote ? 'selection' : usePageScope ? 'page' : 'paper';
    const ev = newEvent({
      paperId: p.id,
      sessionId: session ? session.id : null,
      action,
      scope: initialScope,
      selectionContext: sel?.context || '',
      continuation,
      quote: sel ? sel.quoteClean || sel.quote || '' : '',
      anchor: imageAnchor || (sel ? sel.anchor || null : null),
      question,
      parentId,
      status: 'streaming',
      hasImage: images.length > 0,
    });
    if (thumb) { try { const blob = await (await fetch(thumb)).blob(); await dbPutThumb(ev.id, blob); } catch (err) { console.warn('缩略图保存失败', err); } }
    if (p.demo) { ev.response = demoAnswer(action, ev.quote, question); ev.status = 'demo'; ev.provider = 'demo'; ev.model = 'demo'; }
    else if (p.noAI) { ev.status = 'unavailable'; ev.error = '这篇论文已设置为不发送给 AI。可以在论文信息里修改。'; }
    else if (!aiReady(s.settings)) { ev.status = 'unavailable'; ev.error = 'AI 未配置。到设置页填入 API Key 后，这里会调用模型。'; }
    s.events.push(ev);
    touchSession(s, p.id);
    store.save();
    setTab('thread');
    if (onUpdate) onUpdate(ev);
    if (ev.status !== 'streaming') return ev;

    const controller = new AbortController();
    state.controllers.set(ev.id, controller);
    const parent = parentId ? s.events.find(x => x.id === parentId) : null;
    let document = '';
    let pageImages = [];
    if (continuation) ev.question = '继续上一条被截断的回答';
    const needsText = continuation ? parent?.docChars : !images.length && !ev.quote && ['ask', 'summarize'].includes(action);
    if (needsText) {
      const pageOnly = usePageScope || (continuation && parent.scope === 'page');
      try {
        const d = pageOnly
          ? await ctx.getCurrentPageContext(retryPage || (continuation ? parent.anchor?.page : null))
          : await ctx.getDocumentText();
        document = d.text || '';
        ev.docSource = d.source;
        ev.docChars = document.length;
        ev.scope = pageOnly ? 'page' : 'paper';
        if (pageOnly && d.page) ev.anchor = { kind: 'pdf', page: d.page, quote: '', rects: [] };
      } catch (err) { console.warn('论文文字提取失败', err); }
      if (!document) {
        state.controllers.delete(ev.id);
        ev.status = 'unavailable';
        ev.error = pageOnly ? '当前页及相邻页没有可用文字。可用截图提问，或手动选择全文。' : '暂无可发送的论文文字。请等 PDF 加载完成，扫描件可用截图提问。';
        store.save();
        refresh();
        return ev;
      }
      store.save();
      refresh();
      if (!continuation && ev.scope === 'paper' && s.settings.attachPageImages && ctx.getPageImages) {
        const bodyEl = () => root.querySelector(`[data-event="${ev.id}"] .answer-body`);
        try {
          pageImages = await ctx.getPageImages((k, n) => { const b = bodyEl(); if (b) b.innerHTML = '<span class="muted">正在生成页面截图 ' + k + ' / ' + n + '…</span>'; });
          ev.imagePages = pageImages.length;
        } catch (err) { console.warn('页面截图失败', err); }
      }
    }
    let user;
    if (images.length && imageMode) {
      user = imagePrompt({ mode: imageMode, title: p.title, page: imageAnchor ? imageAnchor.page : '', pageText, question });
    } else if (ev.scope === 'page') {
      user = document + '\n\n' + userPrompt({ action, title: p.title, question, parent, continuation });
    } else {
      user = userPrompt({ action, quote: ev.quote, context: sel?.context || '', title: p.title, question, parent, document, continuation });
      if (pageImages.length) user += PAGE_IMAGES_NOTE;
    }
    const allImages = images.length ? images : pageImages;
    const effort = action === 'translate' ? 'low' : (images.length && s.settings.ai.effort !== 'high') ? 'low' : s.settings.ai.effort;
    let buffer = '';
    const result = await streamAnswer({
      settings: s.settings, user, effort, signal: controller.signal, fast: action === 'translate' && !allImages.length, images: allImages,
      system: action === 'translate' && !allImages.length ? translatorPrompt(s.settings) : null,
      onStatus: st => {
        const bodyEl = root.querySelector(`[data-event="${ev.id}"] .answer-body`);
        if (bodyEl && st === 'thinking' && !ev.response) bodyEl.innerHTML = '<span class="muted">模型思考中…</span>';
        ev.thinking = st === 'thinking';
        if (onUpdate) onUpdate(ev);
      },
      onDelta: t => {
        buffer += t; ev.response = buffer;
        const bodyEl = root.querySelector(`[data-event="${ev.id}"] .answer-body`);
        if (bodyEl) { render(bodyEl, markdownLite(buffer)); renderMath(bodyEl); bodyEl.parentElement.parentElement.scrollTop = bodyEl.parentElement.parentElement.scrollHeight; }
        if (onUpdate) onUpdate(ev);
      },
    });
    state.controllers.delete(ev.id);
    ev.response = result.text || buffer;
    ev.model = result.model || ''; ev.provider = result.provider || s.settings.ai.provider; ev.latencyMs = result.latencyMs;
    if (result.ok) { ev.status = 'done'; if (result.truncated) { ev.truncated = true; ev.response += '\n\n（输出达到长度上限，已截断，可点「继续生成」）'; } }
    else if (result.aborted) { ev.status = 'done'; ev.response += '\n\n（已停止）'; }
    else { ev.status = 'error'; ev.error = result.error || '请求失败'; }
    store.save();
    refresh();
    if (onUpdate) onUpdate(ev);
    return ev;
  }

  function focusAsk(sel) {
    setTab('thread');
    state.askContext = sel; state.parent = null; updateAskCtx();
    $('#askBox', root).focus();
  }

  shell();
  const panel = createNotesPanel($('#assistantBody', root), ctx);
  updateAskCtx();
  setTab(state.tab);

  return {
    runAction,
    refresh,
    setTab,
    focusAsk,
    attachImage,
    flushPending: flushPendingReview,
    updateContext() { updateAskCtx(); panel.updatePage(); },
    openNotes(kind) { ctx.onToggle(true); setTab('notes'); panel.reset(kind); },
    showEvent: id => reveal('thread', `[data-event="${id}"]`),
    showNote(id) { ctx.onToggle(true); setTab('notes'); return panel.reveal(id); },
    destroy() { lifeEvents.dispose(); destroyReviewAutosave(); panel.destroy(); state.destroyed = true; for (const c of state.controllers.values()) c.abort(); },
  };
}
