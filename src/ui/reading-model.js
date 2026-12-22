// Derived view state only. Keep PDF storage and the library schema independent of UI choices.
export const byRecent = (a, b) => (b.lastOpenedAt || '').localeCompare(a.lastOpenedAt || '');
const norm = value => String(value || '').normalize('NFKC').toLowerCase().trim();
function search(query) {
  const terms = norm(query).split(/\s+/);
  return fields => {
    const text = norm(fields.join(' '));
    return terms.every(term => text.includes(term));
  };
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
  list.sort(newest ? time : (a,b) =>
    (a.anchor?.page || 0) - (b.anchor?.page || 0) || pos(a) - pos(b) || time(a,b));
  return { list, total };
}

// Prefer the edge nearest the selection. If it spans the viewport, dock the
// toolbar in the header, which is outside the scrollable document.
export function placeTools(rect, size, area) {
  const gap = 8;
  const above = rect.top - size.height - gap;
  const below = rect.bottom + gap;
  const top = above >= gap ? above : below + size.height <= area.height - gap ? below : gap;
  const center = rect.left + rect.width / 2;
  const left = Math.max(gap, Math.min(center - size.width / 2, area.width - size.width - gap));
  return { left, top };
}
