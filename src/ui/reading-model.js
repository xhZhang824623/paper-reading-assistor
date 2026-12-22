// Derived view state only. Keep PDF storage and the library schema independent of UI choices.
export const byRecent = (a, b) => (b.lastOpenedAt || '').localeCompare(a.lastOpenedAt || '');
const norm = value => String(value || '').normalize('NFKC').toLowerCase().trim();

function search(query) {
  const terms = norm(query).split(/\s+/).filter(Boolean);
  return fields => {
    if (!terms.length) return true;
    const text = norm(fields.join(' '));
    return terms.every(term => text.includes(term));
  };
}

// Detect raw unenriched PDF filenames or publisher/arXiv identifiers (e.g. "s41586-026-11441-3", "2412.01234v2").
export function isRawIdentifierTitle(title, fileName = '') {
  const t = String(title || '').trim();
  if (!t || /\s/.test(t)) return false;
  if (/[\u4e00-\u9fff]/.test(t)) return false;
  const stem = String(fileName || '').trim().replace(/\.pdf$/i, '');
  if (stem && t.toLowerCase() === stem.toLowerCase()) return true;
  return /\d/.test(t) && /[-_./]/.test(t);
}

// Smart compact title for narrow rails: middle-ellipsis for unbroken raw identifiers, clean tail trim otherwise.
export function compactPaperTitle(title, maxLen = 28) {
  const t = String(title || '').trim();
  if (t.length <= maxLen) return t;
  if (!/\s/.test(t) && !/[\u4e00-\u9fff]/.test(t) && maxLen >= 14) {
    const head = Math.ceil((maxLen - 1) * 0.56);
    const tail = Math.max(4, maxLen - 1 - head);
    return t.slice(0, head) + '…' + t.slice(-tail);
  }
  return t.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

export function paperJumpHref(paperId, target = null) {
  const base = '#/read/' + encodeURIComponent(paperId);
  if (!target) return base;
  if (target.noteId) return `${base}/note/${encodeURIComponent(target.noteId)}`;
  if (target.eventId) return `${base}/event/${encodeURIComponent(target.eventId)}`;
  if (target.knowledgeId) return `${base}/knowledge/${encodeURIComponent(target.knowledgeId)}`;
  if (target.page) return `${base}/page/${encodeURIComponent(target.page)}`;
  return base;
}

export function libraryResults(papers, notes, { q, status, category, sort, group }) {
  const match = search(q);
  const counts = new Map();
  for (const n of notes) {
    const c = counts.get(n.paperId) || { total: 0, open: 0 };
    c.total++;
    if (n.type === 'question' && !n.resolved) c.open++;
    counts.set(n.paperId, c);
  }
  const recent = papers.filter(p => p.lastOpenedAt).sort(byRecent)[0];
  const total = { all: 0, reading: 0, marked: 0, questions: 0 };
  const list = [];
  for (const p of papers) {
    if ((status && p.status !== status) || (category && p.category !== category)) continue;
    if (!match([p.title, p.authors, p.year, p.venue, p.doi, p.arxivId, p.abstract, p.category, ...(p.tags || [])])) continue;
    const count = counts.get(p.id) || { total: 0, open: 0 };
    const groups = { all: true, reading: p.status === 'reading', marked: count.total > 0, questions: count.open > 0 };
    for (const key of Object.keys(total)) if (groups[key]) total[key]++;
    if (groups[group || 'all']) list.push({ paper: p, count, resume: recent === p });
  }
  const order = {
    title: (a, b) => a.paper.title.localeCompare(b.paper.title, 'zh-CN', { numeric: true }),
    recent: (a, b) => byRecent(a.paper, b.paper),
    year: (a, b) => String(b.paper.year || '').localeCompare(String(a.paper.year || '')),
    marked: (a, b) => b.count.total - a.count.total,
  }[sort];
  list.sort((a, b) => order?.(a, b) || (b.paper.createdAt || '').localeCompare(a.paper.createdAt || ''));
  return { list, total };
}

export function noteResults(notes, { q, page, kind, newest }) {
  const match = search(q);
  const total = { all: 0, comment: 0, question: 0, highlight: 0 };
  const list = [];
  for (const n of notes) {
    const a = n.anchor;
    if (page && !(a?.page <= page && (a.endPage || a.page) >= page)) continue;
    if (!match([n.quote, n.text])) continue;
    total.all++;
    total[n.type]++;
    if (!kind || kind === 'all' || n.type === kind) list.push(n);
  }
  const time = (a, b) => (b.at || '').localeCompare(a.at || '');
  const pos = n => n.anchor?.rects?.[0]?.y ?? n.anchor?.start ?? Infinity;
  list.sort(newest ? time : (a, b) =>
    (a.anchor?.page || 0) - (b.anchor?.page || 0) || pos(a) - pos(b) || time(a, b));
  return { list, total };
}

// Unified cross-paper knowledge stream: questions, notes, highlights, paper reviews, and knowledge terms.
export function knowledgeStream(state, { q = '', segment = 'all', termKind = '', termStatus = '', dueIds = new Set() } = {}) {
  const match = search(q);
  const paperMap = new Map((state.papers || []).map(p => [p.id, p]));
  const total = { all: 0, question: 0, comment: 0, highlight: 0, review: 0, term: 0 };
  const entries = [];

  for (const n of (state.notes || [])) {
    const paper = paperMap.get(n.paperId);
    const kind = n.type === 'question' ? 'question' : n.type === 'comment' ? 'comment' : 'highlight';
    entries.push({
      streamKind: kind,
      id: 'note:' + n.id,
      at: n.at || '',
      paperId: n.paperId,
      paperTitle: paper?.title || '已删除的论文',
      page: n.anchor?.page || null,
      color: n.color || 'yellow',
      quote: n.quote || '',
      text: n.text || '',
      resolved: !!n.resolved,
      note: n,
      href: paperJumpHref(n.paperId, { noteId: n.id }),
      searchFields: [n.quote, n.text, paper?.title, paper?.authors],
    });
  }

  for (const e of (state.events || [])) {
    if (e.feedback !== 'unclear') continue;
    const paper = paperMap.get(e.paperId);
    entries.push({
      streamKind: 'question',
      id: 'event:' + e.id,
      at: e.feedbackAt || e.at || '',
      paperId: e.paperId,
      paperTitle: paper?.title || '已删除的论文',
      page: e.anchor?.page || null,
      color: 'yellow',
      quote: e.quote || '',
      text: e.question || '标记为「仍不理解」的 AI 讨论',
      resolved: false,
      event: e,
      href: paperJumpHref(e.paperId, { eventId: e.id }),
      searchFields: [e.question, e.quote, e.response, paper?.title],
    });
  }

  for (const [paperId, r] of Object.entries(state.reviews || {})) {
    if (!r) continue;
    const summary = r.human?.summary || '';
    const takeaways = r.human?.takeaways || '';
    const gaps = r.human?.gaps || '';
    const aiSummary = r.ai?.summary || '';
    if (!summary && !takeaways && !gaps && !aiSummary && !r.savedAt) continue;
    const paper = paperMap.get(paperId);
    if (!paper) continue;
    entries.push({
      streamKind: 'review',
      id: 'review:' + paperId,
      at: r.savedAt || r.draftAt || r.ai?.generatedAt || paper.lastOpenedAt || paper.createdAt || '',
      paperId,
      paperTitle: paper.title,
      paperStatus: paper.status,
      review: r,
      summary,
      takeaways,
      gaps,
      aiSummary,
      href: '#/review/' + encodeURIComponent(paperId),
      readHref: paperJumpHref(paperId),
      searchFields: [paper.title, paper.authors, summary, takeaways, gaps, aiSummary],
    });
  }

  for (const k of (state.knowledge || [])) {
    const paper = paperMap.get(k.paperId);
    const ev = k.sourceEventId ? (state.events || []).find(e => e.id === k.sourceEventId) : null;
    const ctxAnchor = k.contexts?.find(c => (!k.paperId || c.paperId === k.paperId) && c.anchor)?.anchor || null;
    const hasPreciseAnchor = a => !!(a && ((Array.isArray(a.rects) && a.rects.length > 0) || a.kind === 'text'));
    const exactAnchor = hasPreciseAnchor(ev?.anchor) || hasPreciseAnchor(ctxAnchor);
    const page = k.contexts?.[0]?.page || ctxAnchor?.page || ev?.anchor?.page || null;
    const due = dueIds.has(k.id);
    const jumpTarget = ev ? { eventId: ev.id }
      : exactAnchor ? { knowledgeId: k.id }
      : page ? { page }
      : null;
    entries.push({
      streamKind: 'term',
      id: 'term:' + k.id,
      at: k.createdAt || '',
      paperId: k.paperId,
      paperTitle: paper?.title || '已删除的论文',
      page,
      exactAnchor,
      due,
      knowledge: k,
      event: ev,
      href: k.paperId ? paperJumpHref(k.paperId, jumpTarget) : '#/knowledge',
      searchFields: [k.term, k.meaning, k.note, k.example, k.sourceQuote, paper?.title, ...(k.contexts || []).map(c => c.sentence)],
    });
  }

  const list = [];
  for (const item of entries) {
    if (!match(item.searchFields)) continue;
    if (item.streamKind === 'term') {
      if (termKind && item.knowledge.kind !== termKind) continue;
      if (termStatus === 'due' && !item.due) continue;
      if (termStatus && termStatus !== 'due' && item.knowledge.status !== termStatus) continue;
    }
    total.all++;
    total[item.streamKind]++;
    if (!segment || segment === 'all' || item.streamKind === segment) list.push(item);
  }

  list.sort((a, b) => {
    const aUrgent = (a.streamKind === 'question' && !a.resolved) || (a.streamKind === 'term' && a.due) ? 1 : 0;
    const bUrgent = (b.streamKind === 'question' && !b.resolved) || (b.streamKind === 'term' && b.due) ? 1 : 0;
    if (segment === 'question' || segment === 'term') {
      if (bUrgent !== aUrgent) return bUrgent - aUrgent;
    }
    return (b.at || '').localeCompare(a.at || '');
  });

  return { list, total };
}

// Prefer the edge nearest the selection. If it spans the viewport, dock the
// toolbar near the top edge, outside the selected lines.
export function placeTools(rect, size, area) {
  const gap = 8;
  const above = rect.top - size.height - gap;
  const below = rect.bottom + gap;
  const top = above >= gap ? above : below + size.height <= area.height - gap ? below : gap;
  const center = rect.left + rect.width / 2;
  const left = Math.max(gap, Math.min(center - size.width / 2, area.width - size.width - gap));
  return { left, top };
}
