// Turn PDF text lines into paragraphs with two-column detection and reading-order reflow.
// Pure module (no DOM, no PDF.js runtime dependency).
const SECTION = /^(\d+(\.\d+)*\.?|[IVX]+\.|[A-Z]\.)\s+[A-Z\u4e00-\u9fff]/;
const ENDS_SENTENCE = /[.?!。？！]["”')\]]*$/;
const HEADING_WORDS = /^(abstract|introduction|references|bibliography|acknowledg\w*|appendix|appendices|conclusions?|related work|methods?|methodology|results|discussion|experiments?|experimental setup|evaluation|background|preliminaries|limitations?|future work|supplementary)\b/i;
const CAPTION_HEAD = /^(fig\.?|figure|tab\.?|table|algorithm)\s*(\d+|[IVX]+)\b/i;

function looksLikeHeading(t) {
  if (t.length > 85 || ENDS_SENTENCE.test(t) || /[,;:，；：]$/.test(t)) return false;
  if (HEADING_WORDS.test(t)) return t.split(/\s+/).length <= 7;
  if (SECTION.test(t)) return t.split(/\s+/).length <= 14;
  return false;
}

const median = arr => {
  const a = arr.slice().sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : 0;
};

// Group raw PDF text items into positioned lines (origin top-left, y = line top, in page points).
// Splits lines not only on vertical baseline shifts, but also across horizontal column gutters / table
// gaps and backward carriage-return jumps at a similar vertical coordinate.
export function linesFromItems(items, convertPoint = null) {
  const lines = [];
  let cur = null;
  const push = () => {
    if (cur && cur.text.trim()) lines.push(cur);
    cur = null;
  };
  for (const it of items || []) {
    if (!it || typeof it.str !== 'string') continue;
    // PDF.js often inserts a synthetic space as wide as the whole column gutter.
    // Preserve the word separator, but measure the next gap from the last visible glyph.
    if (!it.str.trim()) {
      if (cur && it.str) cur.text += ' ';
      if (it.hasEOL) push();
      continue;
    }
    const t = it.transform || [1, 0, 0, 1, 0, 0];
    const h = Math.abs(it.height || t[3] || t[0]) || 10;
    const rawX = typeof it.x === 'number' ? it.x : t[4];
    const rawY = typeof it.y === 'number' ? it.y : t[5];
    const [vx, vy] = convertPoint ? convertPoint(rawX, rawY) : [rawX, rawY];
    const w = typeof it.width === 'number' ? it.width : 0;

    if (cur) {
      const sameBaseline = Math.abs(vy - cur.base) <= Math.max(cur.h, h) * 0.5;
      const gap = vx - cur.right;
      const gutterSplit = gap > Math.max(cur.h * 1.8, 18);
      const backwardSplit = vx < cur.x - cur.h * 2 || vx < cur.right - Math.max(cur.h * 3, 24);
      if (!sameBaseline || gutterSplit || backwardSplit) push();
    }

    if (!cur) {
      cur = { text: it.str, x: vx, right: vx + w, base: vy, h };
    } else {
      const gap = vx - cur.right;
      if (
        cur.text.length > 0 &&
        gap > cur.h * 0.28 &&
        !/\s$/.test(cur.text) &&
        !/^\s/.test(it.str) &&
        !/[-–—/($[{]$/.test(cur.text) &&
        !/^[,.;:?!)\]}]/.test(it.str)
      ) {
        cur.text += ' ';
      }
      cur.text += it.str;
      cur.x = Math.min(cur.x, vx);
      cur.right = Math.max(cur.right, vx + w);
      cur.h = Math.max(cur.h, h);
    }
    if (it.hasEOL) push();
  }
  push();
  return lines.map(l => ({
    text: l.text.trim(),
    x: l.x,
    y: l.base - l.h * 0.85,
    w: Math.max(0, l.right - l.x),
    h: l.h * 1.1,
  }));
}

function effWidth(l) {
  return typeof l.w === 'number' && l.w > 0 ? l.w : Math.max(l.h || 10, l.text.length * ((l.h || 10) * 0.48));
}

// Detect single- vs two-column academic layout and arrange lines in true reading order:
// Top spanning blocks -> Left column (top to bottom) -> Right column (top to bottom) -> Bottom spanning blocks
// (splitting into multiple vertical bands when a spanning figure/table sits mid-page).
export function orderLinesForReading(lines, { pageWidth = 0 } = {}) {
  const items = (lines || []).filter(l => l && typeof l.x === 'number' && typeof l.y === 'number' && typeof l.h === 'number');
  const colOf = new Map();
  const bandStarts = new Set();
  if (!items.length) return { twoColumn: false, pageWidth: pageWidth || 0, lines: items, colOf, bandStarts };

  const bodyH = items.filter(l => String(l.text || '').length >= 25).map(l => l.h);
  const medianH = median(bodyH.length >= 3 ? bodyH : items.map(l => l.h)) || 10;

  const minX = Math.min(...items.map(l => l.x));
  const maxR = Math.max(...items.map(l => l.x + effWidth(l)));
  const W = pageWidth > 0 ? pageWidth : (minX > 0 && minX < maxR * 0.35 ? maxR + minX : maxR);
  if (W <= 0) {
    items.forEach(l => colOf.set(l, 'single'));
    return { twoColumn: false, pageWidth: 0, lines: items, colOf, bandStarts };
  }

  const gutterL = W * 0.48;
  const gutterR = W * 0.52;
  const rawCol = new Map();

  for (const l of items) {
    const left = l.x;
    const right = l.x + effWidth(l);
    if (left < W * 0.44 && right > W * 0.56) rawCol.set(l, 'full');
    else if (left >= gutterL) rawCol.set(l, 'right');
    else if (left < gutterL && right <= gutterR) rawCol.set(l, 'left');
    else rawCol.set(l, 'center');
  }

  const isSubstantial = l => String(l.text || '').trim().length >= 8 || effWidth(l) > W * 0.12;
  const leftSubst = items.filter(l => rawCol.get(l) === 'left' && isSubstantial(l));
  const rightSubst = items.filter(l => rawCol.get(l) === 'right' && isSubstantial(l));
  const minRightY = Math.min(...rightSubst.map(l => l.y));
  const maxRightY = Math.max(...rightSubst.map(l => l.y));
  const minLeftY = Math.min(...leftSubst.map(l => l.y));
  const maxLeftY = Math.max(...leftSubst.map(l => l.y));
  const twoColumn = leftSubst.length >= 2 && rightSubst.length >= 2
    && Math.max(minLeftY, minRightY) <= Math.min(maxLeftY, maxRightY) + medianH * 2.5;

  const sortByYX = arr => arr.slice().sort((a, b) => {
    const tol = Math.min(a.h || medianH, b.h || medianH) * 0.4;
    return Math.abs(a.y - b.y) > tol ? a.y - b.y : a.x - b.x;
  });

  if (!twoColumn) {
    // Preserve input order when already monotonic; otherwise sort top-to-bottom.
    let monotonic = true;
    for (let i = 1; i < items.length; i++) {
      if (items[i].y < items[i - 1].y - medianH * 0.6) { monotonic = false; break; }
    }
    const ordered = monotonic ? items.slice() : sortByYX(items);
    ordered.forEach(l => colOf.set(l, 'single'));
    return { twoColumn: false, pageWidth: W, lines: ordered, colOf, bandStarts };
  }

  const byY = sortByYX(items);
  const leftColX = median(leftSubst.map(l => l.x));
  const hasPeer = (l, side) => byY.some(o => o !== l && rawCol.get(o) === side && Math.abs((o.y + o.h * 0.5) - (l.y + l.h * 0.5)) < Math.max(l.h, o.h) * 0.85);

  for (const l of byY) {
    const rc = rawCol.get(l);
    const left = l.x;
    const right = l.x + effWidth(l);
    const center = (left + right) * 0.5;
    if (rc === 'center') {
      if (!hasPeer(l, 'left') && !hasPeer(l, 'right') && Math.abs(center - W * 0.5) < W * 0.18) {
        colOf.set(l, 'full');
      } else {
        colOf.set(l, left < W * 0.44 || center < W * 0.5 ? 'left' : 'right');
      }
    } else if (rc === 'left' && l.y + l.h * 0.5 < minRightY && !hasPeer(l, 'right')) {
      if ((l.h > medianH * 1.18 && l.x > leftColX + medianH * 1.8) || (HEADING_WORDS.test(l.text) && Math.abs(center - W * 0.5) < W * 0.16)) {
        colOf.set(l, 'full');
      } else {
        colOf.set(l, 'left');
      }
    } else {
      colOf.set(l, rc);
    }
  }

  // Promote short centered headings (e.g. "Abstract") directly above a spanning block.
  for (let i = byY.length - 2; i >= 0; i--) {
    const cur = byY[i], next = byY[i + 1];
    if (colOf.get(cur) !== 'full' && colOf.get(next) === 'full' && !hasPeer(cur, 'left') && !hasPeer(cur, 'right')) {
      const center = cur.x + effWidth(cur) * 0.5;
      const gap = next.y - (cur.y + cur.h);
      if (gap >= -cur.h * 0.3 && gap < medianH * 1.8 && (looksLikeHeading(cur.text) || cur.h > medianH * 1.15) && Math.abs(center - W * 0.5) < W * 0.2) {
        colOf.set(cur, 'full');
      }
    }
  }

  // Promote trailing short lines of a spanning block (e.g. final partial line of Abstract or Figure caption).
  for (let i = 1; i < byY.length; i++) {
    const prev = byY[i - 1], cur = byY[i];
    if (colOf.get(prev) === 'full' && colOf.get(cur) === 'left' && !hasPeer(cur, 'right')) {
      const gap = cur.y - (prev.y + prev.h);
      const sameAlign = Math.abs(cur.x - prev.x) < medianH * 2.5;
      const centeredFollow = Math.abs((cur.x + effWidth(cur) * 0.5) - (prev.x + effWidth(prev) * 0.5)) < W * 0.12 && Math.abs(cur.h - prev.h) < 0.8;
      if (gap >= -cur.h * 0.3 && gap < Math.max(prev.h, medianH) * 0.85 && (sameAlign || centeredFollow) && !looksLikeHeading(cur.text)) {
        colOf.set(cur, 'full');
      }
    }
  }

  // Each spanning line closes the current pair of columns. Within a band, y is
  // already sorted, so appending all right-hand lines after the left is enough.
  const ordered = [];
  let rightLines = [], full = null;
  for (const line of byY) {
    const column = colOf.get(line);
    if (full !== (column === 'full')) {
      ordered.push(...rightLines);
      rightLines = [];
      full = column === 'full';
      bandStarts.add(ordered.length);
    }
    (column === 'right' ? rightLines : ordered).push(line);
  }
  ordered.push(...rightLines);

  return { twoColumn: true, pageWidth: W, lines: ordered, colOf, bandStarts };
}

// lines: [{ text, x?, y?, w?, h?, brk? }]. Returns [{ text, lines, heading, column }].
export function reflowLines(lines, { geometry = true, pageWidth = 0 } = {}) {
  const cleaned = (lines || [])
    .map(l => ({ ...l, text: String(l.text || '').replace(/\s+/g, ' ').trim() }))
    .filter(l => l.text && !/^\d{1,3}$/.test(l.text));
  const geo = geometry && cleaned.length > 0 && cleaned.every(l => typeof l.y === 'number' && typeof l.h === 'number' && typeof l.x === 'number');
  const layout = geo ? orderLinesForReading(cleaned, { pageWidth }) : { twoColumn: false, lines: cleaned, colOf: new Map(), bandStarts: new Set() };
  const items = layout.lines;

  const lens = items.map(l => l.text.length);
  const body = lens.filter(n => n >= 25);
  const medianLen = median(body.length >= 3 ? body : lens) || 80;
  const bodyH = geo ? items.filter(l => l.text.length >= 25).map(l => l.h) : [];
  const medianH = geo ? (median(bodyH.length >= 3 ? bodyH : items.map(l => l.h)) || 10) : 0;

  const out = [];
  let cur = null;
  const flush = () => { if (cur && cur.text) out.push(cur); cur = null; };
  const start = (l, heading = false) => {
    cur = { text: l.text, lines: [l], heading, column: layout.colOf.get(l) || 'single' };
  };
  const append = l => {
    if (/\p{Ll}-$/u.test(cur.text) && /^\p{Ll}/u.test(l.text)) cur.text = cur.text.slice(0, -1) + l.text;
    else cur.text += ' ' + l.text;
    cur.lines.push(l);
  };

  for (const [index, l] of items.entries()) {
    const prev = cur ? cur.lines[cur.lines.length - 1] : null;
    const bandBreak = geo && layout.bandStarts.has(index);
    const bigFont = geo && l.h > medianH * 1.15 && l.text.length < 90 && !CAPTION_HEAD.test(l.text);
    const heading = bigFont || looksLikeHeading(l.text);
    if (heading) {
      // Consecutive lines of one multi-line title/heading stay together within the same band/column.
      const sameCol = !geo || layout.colOf.get(l) === (prev && layout.colOf.get(prev));
      if (cur && cur.heading && prev && !bandBreak && sameCol && (!geo || (Math.abs(l.h - prev.h) < 0.8 && l.y - (prev.y + prev.h) < medianH * 1.1))) {
        append(l);
        continue;
      }
      flush();
      start(l, true);
      continue;
    }
    if (!cur) { start(l); continue; }
    let brk = !!l.brk || cur.heading || bandBreak || CAPTION_HEAD.test(l.text);
    if (!brk && geo) {
      const prevCol = layout.colOf.get(prev);
      const curCol = layout.colOf.get(l);
      const sameColumn = prevCol === curCol && Math.abs(l.x - prev.x) < medianH * 6;
      const gap = l.y - (prev.y + prev.h);
      const indent = l.x - prev.x;
      if (sameColumn && (gap > medianH * 0.6 || gap < -prev.h * 0.5)) brk = true;
      else if (sameColumn && indent > medianH * 0.7) brk = true;
      else if (!sameColumn) {
        // A paragraph may continue across a column boundary, including a split word.
        if (prevCol !== curCol) brk = ENDS_SENTENCE.test(prev.text) || !/^\p{Ll}/u.test(l.text);
        else if (gap < -prev.h * 0.5 || gap > medianH * 0.6 || ENDS_SENTENCE.test(prev.text)) brk = true;
      }
    } else if (!brk) {
      if (prev.text.length < medianLen * 0.85 && ENDS_SENTENCE.test(prev.text)) brk = true;
    }
    if (brk) { flush(); start(l); } else append(l);
  }
  flush();

  // Geometry that produced almost no breaks (no indents, no spacing) falls back to text rules,
  // preserving the reading order already established by orderLinesForReading.
  if (geo && !layout.twoColumn && items.length > 20 && out.length < 3) {
    return reflowLines(items, { geometry: false });
  }
  return out;
}

export function reflowPage(raw) {
  const lines = [];
  let brk = false;
  for (const t of String(raw || '').replace(/\r\n?/g, '\n').split('\n')) {
    if (!t.trim()) { brk = true; continue; }
    lines.push({ text: t, brk });
    brk = false;
  }
  return reflowLines(lines).map(p => p.text);
}

// Compose a text document from page texts: a page marker line, then the page's paragraphs.
export function composePages(pages) {
  const parts = [];
  pages.forEach((text, i) => {
    const paras = reflowPage(text);
    if (!paras.length) return;
    parts.push(`[第 ${i + 1} 页]`);
    parts.push(...paras);
  });
  return parts.join('\n\n');
}

export const isPageMarker = t => /^\[第 \d+ 页\]$/.test(String(t || '').trim());

// Generate a smart section outline when a PDF has no embedded bookmark outline.
// pagesInfo: [{ page, height, paras: [{ text, lines, heading }] }]
export function extractSmartOutline(pagesInfo) {
  const headerFreq = new Map();
  for (const pg of pagesInfo || []) {
    const H = pg.height || 800;
    for (const p of pg.paras || []) {
      if (!p.heading) continue;
      const y = p.lines && p.lines[0] ? p.lines[0].y : H * 0.5;
      if (y < H * 0.09 || y > H * 0.91) {
        const k = p.text.toLowerCase();
        headerFreq.set(k, (headerFreq.get(k) || 0) + 1);
      }
    }
  }

  const out = [];
  const seen = new Set();
  for (const pg of pagesInfo || []) {
    const H = pg.height || 800;
    for (const p of pg.paras || []) {
      if (!p.heading) continue;
      const t = String(p.text || '').trim();
      if (!t || t.length < 3 || t.length > 95) continue;
      if (CAPTION_HEAD.test(t)) continue;
      if ((headerFreq.get(t.toLowerCase()) || 0) >= 3) continue;
      const letters = (t.match(/[A-Za-z\u4e00-\u9fff]/g) || []).length;
      if (letters < 3) continue;

      const secMatch = /^(\d+(?:\.\d+)*\.?|[IVX]+\.|[A-Z]\.)\s+/.exec(t);
      let level = 0;
      if (secMatch) {
        const token = secMatch[1].replace(/\.$/, '');
        if (/^\d+(\.\d+)+$/.test(token)) level = Math.min(2, token.split('.').length - 1);
        else if (/^[A-Z]$/.test(token) && !/^[IVX]$/.test(token) && out.some(x => /^[IVX]+\./.test(x.title))) level = 1;
      }
      const dedupKey = pg.page + ':' + t.toLowerCase();
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      const yRatio = p.lines && p.lines[0] && H > 0 ? Math.max(0, Math.min(0.95, p.lines[0].y / H)) : 0;
      out.push({ title: t, page: pg.page, yRatio, level, auto: true });
    }
  }
  return out;
}
