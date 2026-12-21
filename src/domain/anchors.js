// Anchors for pasted text and PDF pages, plus academic citation/caption locators. Pure module.

export const HIGHLIGHT_COLORS = [
  { id: 'yellow', label: '核心结论', short: '结论' },
  { id: 'blue', label: '方法细节', short: '方法' },
  { id: 'green', label: '实验数据', short: '数据' },
  { id: 'red', label: '存疑/局限', short: '存疑' },
];

export function highlightColorMeta(color) {
  return HIGHLIGHT_COLORS.find(c => c.id === color) || HIGHLIGHT_COLORS[0];
}

export function normalizeWS(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

// Split pasted text into paragraphs and compute each paragraph's offset in the flat text.
export function paragraphize(text) {
  const src = String(text || '').replace(/\r\n?/g, '\n');
  const out = [];
  const re = /\n\s*\n/g;
  let last = 0, m;
  while ((m = re.exec(src))) {
    pushPara(src, last, m.index, out);
    last = m.index + m[0].length;
  }
  pushPara(src, last, src.length, out);
  return { text: src, paragraphs: out };
}

function pushPara(src, start, end, out) {
  // trim leading/trailing whitespace but keep offsets exact
  let s = start, e = end;
  while (s < e && /\s/.test(src[s])) s++;
  while (e > s && /\s/.test(src[e - 1])) e--;
  if (e > s) out.push({ start: s, end: e, text: src.slice(s, e) });
}

// Find a quote in text. Prefer an occurrence whose surrounding context matches prefix/suffix.
// Returns {start, end, confidence} or null.
export function locateQuote(text, quote, prefix = '', suffix = '') {
  const src = String(text || '');
  const q = String(quote || '');
  if (!q) return null;
  const candidates = [];
  let i = src.indexOf(q);
  while (i !== -1) { candidates.push(i); i = src.indexOf(q, i + 1); }
  if (candidates.length === 1) return { start: candidates[0], end: candidates[0] + q.length, confidence: 1 };
  if (candidates.length > 1) {
    let best = candidates[0], bestScore = -1;
    for (const c of candidates) {
      const before = src.slice(Math.max(0, c - prefix.length), c);
      const after = src.slice(c + q.length, c + q.length + suffix.length);
      const score = (prefix && before === prefix ? 2 : 0) + (suffix && after === suffix ? 2 : 0);
      if (score > bestScore) { bestScore = score; best = c; }
    }
    return { start: best, end: best + q.length, confidence: bestScore > 0 ? 0.9 : 0.5 };
  }
  // Whitespace-insensitive fallback.
  const nq = normalizeWS(q);
  if (!nq) return null;
  const map = [];
  let norm = '';
  let prevSpace = true;
  for (let k = 0; k < src.length; k++) {
    const ch = src[k];
    if (/\s/.test(ch)) { if (!prevSpace) { norm += ' '; map.push(k); } prevSpace = true; }
    else { norm += ch; map.push(k); prevSpace = false; }
  }
  const j = norm.indexOf(nq);
  if (j === -1) return null;
  return { start: map[j], end: map[j + nq.length - 1] + 1, confidence: 0.7 };
}

export function makeTextAnchor(text, start, end, context = 40) {
  const src = String(text || '');
  return {
    kind: 'text',
    quote: src.slice(start, end),
    prefix: src.slice(Math.max(0, start - context), start),
    suffix: src.slice(end, end + context),
    start, end,
  };
}

// Resolve a text anchor against the current text. Uses stored offsets when they still match,
// otherwise relocates by quote and context.
export function resolveTextAnchor(text, anchor) {
  if (!anchor || anchor.kind !== 'text') return null;
  const src = String(text || '');
  if (Number.isInteger(anchor.start) && Number.isInteger(anchor.end) && src.slice(anchor.start, anchor.end) === anchor.quote) {
    return { start: anchor.start, end: anchor.end, confidence: 1 };
  }
  return locateQuote(src, anchor.quote, anchor.prefix, anchor.suffix);
}

// Split a paragraph's text into segments according to marks (ranges relative to the paragraph).
// marks: [{start, end, id, kind, color?}] ; returns [{text, marks: [ {id, kind, color} ]}]
export function segmentText(text, marks) {
  const src = String(text || '');
  const points = new Set([0, src.length]);
  const valid = (marks || []).filter(m => m && m.end > m.start).map(m => ({ ...m, start: Math.max(0, m.start), end: Math.min(src.length, m.end) })).filter(m => m.end > m.start);
  for (const m of valid) { points.add(m.start); points.add(m.end); }
  const sorted = [...points].sort((a, b) => a - b);
  const segs = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i], b = sorted[i + 1];
    if (b <= a) continue;
    const covering = valid.filter(m => m.start <= a && m.end >= b).map(m => ({ id: m.id, kind: m.kind, color: m.color }));
    segs.push({ text: src.slice(a, b), marks: covering });
  }
  return segs;
}

// Project flat-text marks onto a paragraph range.
export function marksForParagraph(para, marks) {
  return (marks || [])
    .filter(m => m.end > para.start && m.start < para.end)
    .map(m => ({ ...m, start: Math.max(m.start, para.start) - para.start, end: Math.min(m.end, para.end) - para.start }));
}

const round = n => Math.round(n * 10000) / 10000;
const roundRects = rects => (rects || []).map(r => ({ x: round(r.x), y: round(r.y), w: round(r.w), h: round(r.h) }));

export function makePdfAnchor({ page, endPage = null, quote, pageText = '', rects = [], extraPages = null }) {
  const loc = locateQuote(pageText, quote);
  const context = 40;
  const out = {
    kind: 'pdf',
    page,
    quote,
    prefix: loc ? pageText.slice(Math.max(0, loc.start - context), loc.start) : '',
    suffix: loc ? pageText.slice(loc.end, loc.end + context) : '',
    rects: roundRects(rects),
  };
  if (endPage && endPage !== page) out.endPage = endPage;
  if (Array.isArray(extraPages) && extraPages.length) {
    out.extraPages = extraPages.map(ep => ({ page: ep.page, rects: roundRects(ep.rects) }));
  }
  return out;
}

export function anchorLabel(anchor) {
  if (!anchor) return '未定位';
  if (anchor.kind === 'pdf') {
    if (anchor.endPage && anchor.endPage !== anchor.page) return `第 ${anchor.page}–${anchor.endPage} 页`;
    return '第 ' + anchor.page + ' 页';
  }
  if (anchor.kind === 'text') {
    if (Number.isInteger(anchor.paragraph)) return '文本第 ' + (anchor.paragraph + 1) + ' 段';
    if (anchor.legacyLabel) return anchor.legacyLabel;
    return '文本片段';
  }
  return '未定位';
}

// PDF text layers break words at line ends ("deter- ministic"); join them for display and prompts.
export function dehyphenate(text) {
  return String(text || '').replace(/(\p{Ll})-\s+(\p{Ll})/gu, '$1$2');
}

// ---------- Academic Citation & Figure/Table/Equation Reference Helpers ----------

function parseBibNums(inner) {
  const nums = [];
  for (const part of String(inner || '').split(/[,;]/)) {
    const t = part.trim();
    const range = /^(\d{1,3})\s*[–—-]\s*(\d{1,3})$/.exec(t);
    if (range) {
      const a = Number(range[1]), b = Number(range[2]);
      if (a >= 1 && b >= a && b - a <= 20) {
        for (let k = a; k <= b; k++) if (!nums.includes(k)) nums.push(k);
      } else {
        if (a >= 1 && !nums.includes(a)) nums.push(a);
        if (b >= 1 && !nums.includes(b)) nums.push(b);
      }
    } else if (/^\d{1,3}$/.test(t)) {
      const n = Number(t);
      if (n >= 1 && !nums.includes(n)) nums.push(n);
    }
  }
  return nums;
}

// Detect whether character `offset` in `lineText` lands on a bibliography citation ([12], [4, 12], [5–7])
// or a figure/table/equation reference (Fig. 3, Figure 2, Table 1, Eq. (4)).
export function detectReferenceAt(lineText, offset) {
  const line = String(lineText || '');
  if (!line || typeof offset !== 'number' || offset < -1 || offset > line.length + 1) return null;
  const candidates = [];

  const addCandidate = (start, end, payload) => {
    if (offset < start - 1 || offset > end + 1) return;
    const dist = offset < start ? start - offset : offset > end ? offset - end : 0;
    candidates.push({ start, end, dist, span: end - start, payload });
  };

  // 1. Bracketed numeric citations: [12], [4, 12], [5-7], [2, 5–8]
  const bibRe = /\[\s*(\d{1,3}(?:\s*[,;–—-]\s*\d{1,3})*)\s*\]/g;
  let m;
  while ((m = bibRe.exec(line))) {
    const nums = parseBibNums(m[1]);
    if (!nums.length) continue;
    let primary = nums[0], bestTokDist = Infinity;
    const tokRe = /\d{1,3}/g;
    let tm;
    while ((tm = tokRe.exec(m[0]))) {
      const n = Number(tm[0]);
      if (!nums.includes(n)) continue;
      const center = m.index + tm.index + tm[0].length * 0.5;
      const d = Math.abs(offset - center);
      if (d < bestTokDist) { bestTokDist = d; primary = n; }
    }
    addCandidate(m.index, m.index + m[0].length, { kind: 'bib', raw: m[0], nums, primary });
  }

  // 2. Figure references: Fig. 3, Figure 2, Figs. 3(a)
  const figRe = /\b(?:Figs?\.?|Figures?)\s*(\d+[A-Za-z]?)(?:\s*\([a-z]\))?/gi;
  while ((m = figRe.exec(line))) {
    addCandidate(m.index, m.index + m[0].length, {
      kind: 'target',
      targetType: 'fig',
      id: m[1],
      label: 'Fig. ' + m[1],
      raw: m[0].trim(),
    });
  }

  // 3. Table references: Table 1, Tab. 2, Table II
  const tabRe = /\b(?:Tabs?\.?|Tables?)\s*(\d+|[IVX]{1,5})\b/gi;
  while ((m = tabRe.exec(line))) {
    addCandidate(m.index, m.index + m[0].length, {
      kind: 'target',
      targetType: 'table',
      id: m[1],
      label: 'Table ' + m[1],
      raw: m[0].trim(),
    });
  }

  // 4. Equation references: Eq. (4), Eq. 4, Equation (2)
  const eqRe = /\b(?:Eqs?\.?|Equations?|Formulas?)\s*(?:\(\s*(\d+[A-Za-z]?)\s*\)|(\d+[A-Za-z]?)\b)/gi;
  while ((m = eqRe.exec(line))) {
    const id = m[1] || m[2];
    addCandidate(m.index, m.index + m[0].length, {
      kind: 'target',
      targetType: 'eq',
      id,
      label: `Eq. (${id})`,
      raw: m[0].trim(),
    });
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => a.dist - b.dist || a.span - b.span);
  return candidates[0].payload;
}

const escRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const REF_HEADING = /^(?:\d+\.?\s+|[IVX]+\.\s+)?(?:bibliography|r\s*e\s*f\s*e\s*r\s*e\s*n\s*c\s*e\s*s)\s*$/i;
const END_REF_HEADING = /^(?:\d+\.?\s+|[IVX]+\.\s+|[A-Z]\.\s+)?(?:appendix|appendices|supplementary|acknowledg\w*)\b/i;

function normRect(line, W, H) {
  if (!line || typeof line.x !== 'number' || !W || !H) return { x: 0.08, y: 0.1, w: 0.84, h: 0.025 };
  return {
    x: Math.max(0, Math.min(0.96, line.x / W)),
    y: Math.max(0, Math.min(0.98, line.y / H)),
    w: Math.max(0.04, Math.min(1 - line.x / W, (line.w || W * 0.4) / W)),
    h: Math.max(0.014, Math.min(0.15, (line.h || 12) / H)),
  };
}

// Search the same reading order as the assistant, retaining offsets for wrapped phrases.
export function searchPage({ page, width, height, lines }, query) {
  const needle = normalizeWS(query).toLowerCase();
  if (!needle) return [];
  let text = '';
  const runs = [];
  for (const line of lines) {
    const s = normalizeWS(line.text).toLowerCase();
    if (!s) continue;
    if (/\p{Ll}-$/u.test(text) && /^\p{Ll}/u.test(s)) {
      text = text.slice(0, -1);
      runs.at(-1).end--;
    } else if (text) text += ' ';
    runs.push({ start: text.length, end: text.length + s.length, line });
    text += s;
  }
  const hits = [];
  let i = 0;
  for (let start = text.indexOf(needle); start >= 0; start = text.indexOf(needle, start + needle.length)) {
    while (runs[i].end <= start) i++;
    const { line, start: a, end: b } = runs[i];
    const rect = normRect(line, width, height);
    // Approximate horizontal glyph position using the run width; y is from PDF geometry.
    rect.x += rect.w * (start - a) / (b - a);
    rect.w *= Math.min(needle.length, b - start) / (b - a);
    hits.push({ page, rect });
  }
  return hits;
}

// Search pagesData: [{ page, width, height, lines: [{ text, x?, y?, w?, h? }] }] for bibliography entries.
export function findBibEntries(pagesData, nums) {
  const pages = pagesData || [];
  if (!pages.length || !Array.isArray(nums) || !nums.length) return [];

  const rows = pages.flatMap(pg => (pg.lines || []).map(line => ({
    pg, line, text: normalizeWS(line.text),
  })));
  const heading = rows.findLastIndex(r => REF_HEADING.test(r.text));
  // Without an explicit heading, prefer the last occurrence of each bracketed
  // number. A prose sentence near the start of a paper can also begin with [n].
  const entries = new Map();
  let entry;
  let lastNumber = 0, entryX = null;
  const startRow = heading < 0 ? Math.floor(rows.length / 2) : heading + 1;
  for (let i = startRow; i < rows.length; i++) {
    const { pg, line, text } = rows[i];
    if (!text || /^\d{1,3}$/.test(text)) continue;
    if (END_REF_HEADING.test(text)) {
      if (heading >= 0) break;
      entry = null;
      continue;
    }
    let start = /^\[\s*(\d{1,3})\s*\]/.exec(text)
      || (heading >= 0 && /^(\d{1,3})\.\s+[A-Z\u4e00-\u9fff“"']/.exec(text));
    if (start && !text.startsWith('[')) {
      const next = Number(start[1]);
      const indent = line.x - entryX;
      // LNCS page ranges often wrap immediately before "241. Springer".
      // The continuation may even look like the next sequential number.
      if ((lastNumber && next !== lastNumber + 1)
          || (entryX != null && indent > (line.h || 10) * 0.7 && indent < pg.width * 0.25)
          || /^\d+\.\s+(?:Springer|Cham|Elsevier|IEEE|ACM)\b/i.test(text) && /[–—-]\s*$/.test(rows[i-1]?.text || '')) {
        start = null;
      }
    }
    if (start) {
      const num = Number(start[1]);
      lastNumber = num;
      entryX = line.x;
      entry = null;
      if (nums.includes(num)) {
        entry = { num, text, page: pg.page, rect: normRect(line, pg.width, pg.height) };
        entries.set(num, entry);
      }
    } else if (entry) {
      const prev = rows[i - 1];
      const h = prev.line.h || 10;
      // With no References heading, never absorb later pages into a possible prose mention.
      if (heading < 0 && prev.pg !== pg) { entry = null; continue; }
      if (prev.pg === pg && Math.abs(line.x - prev.line.x) < h * 6 && line.y - prev.line.y > h * 2.6) {
        entry = null;
        continue;
      }
      entry.text += ' ' + text;
    }
  }
  return nums.map(n => entries.get(n)).filter(Boolean).map(e => ({ ...e, text: dehyphenate(e.text) }));
}

// Find up to `maxSnippets` citing sentences in the body for bibliography number `num`.
export function findCitingContexts(pagesData, num, maxSnippets = 4) {
  const out = [];
  for (const pg of pagesData || []) {
    const lines = pg.lines || [];
    const cut = lines.findIndex(l => REF_HEADING.test(normalizeWS(l.text)));
    collectCitesFromLines(cut < 0 ? lines : lines.slice(0, cut), pg.page, num, out, maxSnippets);
    if (cut >= 0 || out.length >= maxSnippets) break;
  }
  return out;
}

function collectCitesFromLines(lines, page, num, out, maxSnippets) {
  const bibRe = /\[\s*(\d{1,3}(?:\s*[,;–—-]\s*\d{1,3})*)\s*\]/g;
  for (let i = 0; i < lines.length && out.length < maxSnippets; i++) {
    const t = String(lines[i].text || '');
    let matched = false, m;
    bibRe.lastIndex = 0;
    while ((m = bibRe.exec(t))) {
      if (parseBibNums(m[1]).includes(num)) { matched = true; break; }
    }
    if (!matched) continue;
    const windowLines = lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 2)).map(l => String(l.text || '').trim());
    out.push(`[第 ${page} 页] ` + dehyphenate(windowLines.join(' ')).replace(/\s+/g, ' ').trim());
    i++; // skip immediate neighbor line to avoid duplicate overlap
  }
}

const ROMAN_MAP = { '1': 'I', '2': 'II', '3': 'III', '4': 'IV', '5': 'V', '6': 'VI', '7': 'VII', '8': 'VIII', '9': 'IX', '10': 'X' };
const ARABIC_MAP = Object.fromEntries(Object.entries(ROMAN_MAP).map(([a, r]) => [r, a]));

function idAlternation(id) {
  const raw = String(id || '').trim();
  const up = raw.toUpperCase();
  const alts = new Set([escRe(raw)]);
  if (ROMAN_MAP[raw]) alts.add(ROMAN_MAP[raw]);
  if (ARABIC_MAP[up]) alts.add(ARABIC_MAP[up]);
  const base = raw.replace(/[A-Za-z]+$/, '');
  if (base && base !== raw && /^\d+$/.test(base)) alts.add(escRe(base));
  return [...alts].join('|');
}

// Locate the page and caption/formula context where Fig. N, Table N, or Eq. (N) is defined.
export function findTargetCaption(pagesData, target) {
  const pages = pagesData || [];
  if (!pages.length || !target || !target.id) return null;
  const { targetType, id } = target;

  if (targetType === 'eq') {
    const eqEnd = new RegExp('(?:^|\\s)\\(\\s*' + escRe(id) + '\\s*\\)\\s*$');
    const proseBeforeEq = new RegExp('\\b(?:Eqs?\\.?|Equations?|Formulas?|Figs?\\.?|Figures?|Tables?|Sec\\.?|in|by|from|see|of)\\s*\\(\\s*' + escRe(id) + '\\s*\\)\\s*$', 'i');
    for (const pg of pages) {
      const lines = pg.lines || [];
      for (let i = 0; i < lines.length; i++) {
        const t = String(lines[i].text || '').trim();
        if (!eqEnd.test(t) || proseBeforeEq.test(t)) continue;
        const ctxLines = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 2)).map(l => String(l.text || '').trim()).filter(Boolean);
        return {
          page: pg.page,
          snippet: dehyphenate(ctxLines.join(' ')).replace(/\s+/g, ' ').trim().slice(0, 380),
          rect: normRect(lines[i], pg.width, pg.height),
        };
      }
    }
    return null;
  }

  const alt = idAlternation(id);
  const prefix = targetType === 'table' ? '(?:Tab\\.?|Table)' : '(?:Fig\\.?|Figure)';
  const tier1 = new RegExp('^\\s*' + prefix + '\\s*(?:' + alt + ')\\s*(?:[.:：|—–-]|\\([a-z]\\)|\\s*$)', 'i');
  const tier2 = new RegExp('^\\s*' + prefix + '\\s*(?:' + alt + ')\\b', 'i');
  const proseVerb = new RegExp('^\\s*' + prefix + '\\s*(?:' + alt + ')\\s+(?:shows?|illustrates?|demonstrates?|depicts?|compares?|presents?|plots?|summarizes?|lists?|gives?|is|are|was|were|in|and|with|for)\\b', 'i');

  const collectCaption = (pg, lines, idx) => {
    const first = lines[idx];
    const parts = [String(first.text || '').trim()];
    let prev = first;
    for (let k = idx + 1; k < Math.min(lines.length, idx + 6); k++) {
      const nl = lines[k];
      const nt = String(nl.text || '').trim();
      if (!nt || /^\d{1,3}$/.test(nt) || /^(?:Fig\.?|Figure|Table|Tab\.)\s*(?:\d+|[IVX]+)\b/i.test(nt)) break;
      if (typeof nl.y === 'number' && typeof prev.y === 'number') {
        const vGap = nl.y - (prev.y + (prev.h || 10));
        if (vGap > (prev.h || 10) * 1.15 || vGap < -(prev.h || 10) * 0.5) break;
        if (typeof nl.x === 'number' && typeof first.x === 'number' && Math.abs(nl.x - first.x) > (first.h || 10) * 10 && parts.length > 1) break;
      }
      parts.push(nt);
      prev = nl;
      if (parts.join(' ').length >= 340) break;
    }
    return {
      page: pg.page,
      snippet: dehyphenate(parts.join(' ')).replace(/\s+/g, ' ').trim().slice(0, 400),
      rect: normRect(first, pg.width, pg.height),
    };
  };

  for (const pg of pages) {
    const lines = pg.lines || [];
    for (let i = 0; i < lines.length; i++) {
      if (tier1.test(String(lines[i].text || '').trim())) return collectCaption(pg, lines, i);
    }
  }
  for (const pg of pages) {
    const lines = pg.lines || [];
    for (let i = 0; i < lines.length; i++) {
      const t = String(lines[i].text || '').trim();
      if (tier2.test(t) && !proseVerb.test(t)) return collectCaption(pg, lines, i);
    }
  }
  return null;
}
