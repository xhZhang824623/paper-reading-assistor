// Paper metadata editing and deletion, shared by library and reader.
import { store } from '../state/store.js';
import { dbDeletePaperFiles } from '../state/db.js';
import { PAPER_STATUS, CATEGORIES } from '../state/schema.js';
import { normalizeArxivId, normalizeDoi, parseIdentifier, safeURL } from '../domain/metadata.js';
import { fetchMetadata, findExistingPaperByMeta, updatePaper } from './import.js';
import { splitTags } from '../state/migrate.js';
import { $, html, modal, closeModal, confirmDialog, toast } from './dom.js';
import { clearReviewDraft } from './review-draft.js';
import { purgePipCardsForPaper } from './pip-cards.js';
import { purgeCommandCacheForPaper } from './command-palette.js';

export function statusOptions(current) {
  return Object.entries(PAPER_STATUS).map(([v, label]) => html`<option value="${v}" ${v === current ? 'selected' : ''}>${label}</option>`);
}

export function editPaperModal(paperId, onSaved) {
  const p = store.state.papers.find(x => x.id === paperId);
  if (!p) return;
  const controller = new AbortController();
  const before = { ...p };
  const dlg = modal({
    title: '论文信息', wide: true,
    onClose: () => controller.abort(),
    body: html`<form id="paperForm" class="form-grid" style="grid-template-columns:repeat(2,minmax(0,1fr))">
      <div class="field full"><label for="paper-title">标题</label><input class="input" id="paper-title" name="title" required value="${p.title}"></div>
      <div class="field"><label for="paper-authors">作者</label><input class="input" id="paper-authors" name="authors" value="${p.authors}" placeholder="按署名顺序"></div>
      <div class="field"><label for="paper-url">来源链接</label><input class="input" id="paper-url" name="url" type="url" value="${p.url}" placeholder="https://"></div>
      <div class="field"><label for="paper-year">年份</label><input class="input" id="paper-year" name="year" value="${p.year}" placeholder="2026"></div>
      <div class="field"><label for="paper-venue">会议 / 期刊</label><input class="input" id="paper-venue" name="venue" value="${p.venue}" placeholder="MICCAI / TMI"></div>
      <div class="field"><label for="paperDOI">DOI</label><input class="input" id="paperDOI" name="doi" value="${p.doi}" placeholder="10.xxxx/xxxxx"></div>
      <div class="field"><label for="paperArxiv">arXiv ID</label><input class="input" id="paperArxiv" name="arxivId" value="${p.arxivId}" placeholder="2412.01234v2"></div>
      <div class="row full" style="margin-bottom:12px">
        <div><button type="button" class="btn btn-sm" data-complete>联网补全 DOI / arXiv 信息</button><p class="hint">仅在点击时向 Crossref 或 arXiv 发送编号。导入本地 PDF 不会自动查询。</p></div>
        <span class="hint" role="status">可粘贴链接。请核对自动填入的结果后再保存。</span>
      </div>
      <div class="field full"><label for="paperAbstract">摘要（Abstract）</label><textarea id="paperAbstract" rows="3" name="abstract">${p.abstract}</textarea></div>
      <div class="field"><label for="paper-category">分类</label><select id="paper-category" name="category">${CATEGORIES.map(c => html`<option ${c === p.category ? 'selected' : ''}>${c}</option>`)}</select></div>
      <div class="field"><label for="paper-status">状态</label><select id="paper-status" name="status">${statusOptions(p.status)}</select></div>
      <div class="field full"><label for="paper-tags">标签（逗号分隔）</label><input class="input" id="paper-tags" name="tags" value="${p.tags.join(', ')}"></div>
      <div class="field full"><label class="checkbox"><input type="checkbox" name="noAI" ${p.noAI ? 'checked' : ''}> 不把这篇论文的内容发送给 AI（审稿稿件、未发表草稿等）</label></div>
      <div class="modal-actions full" style="position:sticky;bottom:0;background:var(--surface);padding:8px 0;margin:0"><button type="button" class="btn" data-cancel>取消</button><button class="btn btn-primary">保存</button></div>
    </form>`,
  });
  const form = $('#paperForm', dlg);
  form.querySelector('[data-cancel]').onclick = () => closeModal();
  const f = form.elements;
  const complete = $('[data-complete]', form);
  const status = $('[role="status"]', form);
  const fields = ['title', 'authors', 'year', 'venue', 'url', 'doi', 'arxivId', 'abstract', 'category'];
  const values = () => Object.fromEntries(fields.map(key => [key, f[key].value.trim()]));
  let fetched;
  complete.onclick = async () => {
    const initial = values();
    const changed = ['arxivId', 'doi', 'url'].find(key => initial[key] && initial[key] !== (p[key] || ''));
    const parsed = changed ? parseIdentifier(initial[changed]) : parseIdentifier(initial.doi)
      || parseIdentifier(initial.arxivId) || parseIdentifier(initial.url) || parseIdentifier(p.fileName) || parseIdentifier(initial.title);
    if (!parsed) {
      status.textContent = '请先填写有效的 DOI、arXiv ID 或来源链接。';
      return;
    }
    complete.disabled = true;
    status.textContent = '正在获取论文信息…';
    try {
      const meta = await fetchMetadata(parsed, controller.signal);
      const current = values();
      if (['doi', 'arxivId', 'url'].some(k => initial[k] !== current[k])) {
        status.textContent = '编号或链接已更改，请重新补全。';
        return;
      }
      for (const key of fields) {
        if (!meta[key] || initial[key] !== current[key]) continue;
        if (key === 'category' && current[key] !== '未分类') continue;
        if (key === 'venue' && current.venue && meta.venue === 'arXiv') continue;
        f[key].value = meta[key];
      }
      fetched = meta;
      status.textContent = '已填入查询结果。核对后点击「保存」，或取消以保留原信息。';
    } catch (err) {
      status.textContent = err.name === 'TimeoutError' ? '请求超时，请稍后重试。' : '无法补全。' + err.message;
    } finally {
      complete.disabled = false;
    }
  };
  form.onsubmit = async e => {
    e.preventDefault();
    const data = values();
    // Keep background updates to fields the user hasn't edited.
    for (const key of fields) {
      if (data[key] === String(before[key] || '').trim() && p[key] !== before[key]) data[key] = p[key];
    }
    const arxivId = normalizeArxivId(data.arxivId);
    if (data.arxivId && !arxivId) { status.textContent = '请核对 arXiv ID。'; f.arxivId.focus(); return; }
    const doi = normalizeDoi(data.doi);
    if (data.doi && !doi) { status.textContent = '请核对 DOI。'; f.doi.focus(); return; }
    const dup = findExistingPaperByMeta(store.state.papers, { arxivId, doi }, p.id);
    if (dup) {
      status.textContent = `编号与「${dup.title}」重复，请核对。`;
      (doi && doi === normalizeDoi(dup.doi || dup.url) ? f.doi : f.arxivId).focus();
      return;
    }
    const url = safeURL(data.url);
    if (data.url && !url) { status.textContent = '来源链接需要是 http 或 https。'; f.url.focus(); return; }
    const saved = await updatePaper(p, {
      ...data, title: data.title || p.title, doi, arxivId, url,
      primaryCategory: arxivId && arxivId === fetched?.arxivId ? fetched.primaryCategory : arxivId === p.arxivId ? p.primaryCategory : '',
      workType: doi && doi === fetched?.doi ? fetched.workType : doi === p.doi ? p.workType : '',
      status: f.status.value,
      tags: splitTags(f.tags.value),
      noAI: f.noAI.checked,
    });
    if (!saved) {
      status.textContent = '保存失败，请检查浏览器存储空间。';
      return;
    }
    closeModal();
    toast('论文信息已存本机', { type: 'ok' });
    onSaved?.(p);
  };
}

// Capture exactly what the user is being asked to remove, including
// changes that leave all displayed counts unchanged.
export function paperScope(s, id) {
  const rows = ['notes','events','knowledge','sessions'].map(k => s[k].filter(x => x.paperId === id));
  const conflicts = s.syncConflicts?.filter(c => c.path === 'papers.' + id ||
    Object.values(c).some(v => v?.paperId === id)) || [];
  return JSON.stringify([s.papers.find(p => p.id === id), ...rows, s.reviews[id], conflicts],
    (_,v) => v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v);
}

export async function deletePaperFlow(paperId) {
  const p = store.state.papers.find(x => x.id === paperId);
  if (!p) return false;
  const confirmation = paperScope(store.state, paperId);
  const counts = {
    notes: store.state.notes.filter(n => n.paperId === paperId).length,
    events: store.state.events.filter(e => e.paperId === paperId).length,
    knowledge: store.state.knowledge.filter(k => k.paperId === paperId).length,
  };
  const ok = await confirmDialog({
    title: '删除这篇论文？',
    message: `「${p.title}」及其 ${counts.notes} 条笔记、${counts.events} 条记录、${counts.knowledge} 条知识条目会一起删除，PDF 也会从浏览器移除。此操作无法撤销。`,
    confirmText: '删除', danger: true,
  });
  if (!ok) return false;
  const thumbs = store.state.events.filter(e => e.paperId === paperId && e.hasImage).map(e => e.id);
  let etag;
  const local = store.storageMode !== 'dropbox-local';
  try {
    etag = await store.commit(s => {
      if (paperScope(s,paperId) !== confirmation || paperScope(store.state,paperId) !== confirmation) {
        throw Error('资料已变化，请重新核对后再删除');
      }
      s.papers = s.papers.filter(x => x.id !== paperId);
      for (const name of ['notes','events','knowledge','sessions']) {
        s[name] = s[name].filter(x => x.paperId !== paperId);
      }
      delete s.reviews[paperId];
      if (s.current.paperId === paperId) s.current.paperId = null;
      if (p.demo) s.settings.demoDismissed = true;
    }, undefined, {files:{id:paperId,remove:true,thumbs}});
  } catch (error) {
    if (local) await store.refreshStatic().catch(() => {});
    toast('删除未确认，请核对最新资料。' + error.message, {type:'error'});
    return false;
  }
  try {
    if (store.state.papers.some(x => x.id === paperId)) throw new Error('仍有引用');
    clearReviewDraft(paperId);
    purgePipCardsForPaper(paperId);
    purgeCommandCacheForPaper(paperId);
    if (!local) await dbDeletePaperFiles(paperId, etag, thumbs);
    toast('已删除', { type: 'ok' });
  } catch {
    toast('记录已删除，文件清理未完成。请检查本地目录。', {type:'error'});
  }
  return true;
}

export function setPaperStatus(paperId, status) {
  const p = store.state.papers.find(x => x.id === paperId);
  if (!p || !PAPER_STATUS[status]) return;
  p.status = status;
  store.save();
}
