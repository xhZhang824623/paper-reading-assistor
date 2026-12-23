// PDF.js based page renderer with selectable text layer, offscreen canvas recycling, and overlays.
import * as pdfjsLib from '../../vendor/pdfjs/pdf.min.mjs';
import { linesFromItems, orderLinesForReading } from '../domain/reflow.js';
import { icon } from './icons.js';
import { dehyphenate } from '../domain/anchors.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('../../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const PADDING = 32;
const ROW_GAP = 12;
const RECYCLE_BUFFER_PAGES = 4;
const RECYCLE_DEBOUNCE_MS = 250;

export class PdfView {
  constructor(container, { onPageChange = null, onRendered = null, onScale = null } = {}) {
    this.container = container;
    this.onPageChange = onPageChange;
    this.onRendered = onRendered;
    this.onScale = onScale;
    this.doc = null;
    this.pages = [];        // {num, proxy, width, height, el, row, side, vp1, rendered, task}
    this.zoom = 'auto';
    this.scale = 1;
    this.notes = [];
    this.markers = [];
    this.searchHits = [];   // [{page, rect, index}]
    this.activeSearchIndex = -1;
    this.texts = {};
    this.lines = {};
    this.side = false;      // show a side column (translation) next to each page
    this.sideRender = null;
    this.destroyed = false;
    this.current = 1;
    this._recycleT = null;
    this._onScroll = () => {
      this._trackPage();
      this._scheduleRecycle();
    };
    this._onResize = () => { if (typeof this.zoom !== 'number') this._relayout(); };
    this.observer = null;
  }

  async load(blob, { zoom = 'auto', page = 1, fraction = null } = {}) {
    const data = await blob.arrayBuffer();
    if (this.destroyed) return;
    this.loadingTask = pdfjsLib.getDocument({ data });
    try {
      this.doc = await this.loadingTask.promise;
    } catch (err) {
      if (this.destroyed) return;
      throw err;
    }
    if (this.destroyed) return;
    this.zoom = zoom || 'auto';
    const wrap = document.createElement('div');
    wrap.className = 'pdf-pages';
    this.container.innerHTML = '';
    this.container.append(wrap);
    this.wrap = wrap;
    for (let i = 1; i <= this.doc.numPages; i++) {
      let proxy;
      try {
        proxy = await this.doc.getPage(i);
      } catch (err) {
        if (this.destroyed) return;
        throw err;
      }
      if (this.destroyed) return;
      const vp = proxy.getViewport({ scale: 1 });
      const el = document.createElement('div');
      el.className = 'pdf-page loading';
      el.dataset.page = String(i);
      el.innerHTML = '<span class="page-num">' + i + '</span>';
      const row = document.createElement('div');
      row.className = 'pdf-row';
      const side = document.createElement('aside');
      side.className = 'pdf-side';
      side.dataset.page = String(i);
      side.hidden = true;
      row.append(el, side);
      wrap.append(row);
      this.pages.push({ num: i, proxy, width: vp.width, height: vp.height, el, row, side, vp1: vp, rendered: false, task: null });
    }
    this._applyScale();
    this.observer = new IntersectionObserver(entries => {
      for (const en of entries) if (en.isIntersecting) this._render(Number(en.target.dataset.page));
    }, { root: this.container, rootMargin: '900px 0px' });
    this.pages.forEach(p => this.observer.observe(p.el));
    this.container.addEventListener('scroll', this._onScroll, { passive: true });
    window.addEventListener('resize', this._onResize);
    // Refit when the reading area itself changes width (assistant collapsed or resized).
    this._lastW = this.container.clientWidth;
    this.ro = new ResizeObserver(() => {
      const w = this.container.clientWidth;
      if (Math.abs(w - this._lastW) < 2 || this.destroyed) return;
      this._lastW = w;
      if (typeof this.zoom !== 'number') { clearTimeout(this._roT); this._roT = setTimeout(() => { if (!this.destroyed) this._relayout(); }, 120); }
    });
    this.ro.observe(this.container);
    this.restorePosition(page, fraction);
    this._trackPage();
    this._scheduleRecycle();
  }

  get pageCount() { return this.pages.length; }

  _computeScale() {
    if (typeof this.zoom === 'number') return this.zoom;
    const maxW = Math.max(...this.pages.map(p => p.width), 1);
    const avail = Math.max(240, this.container.clientWidth - PADDING - (this.side ? ROW_GAP : 0));
    // Default to a readable column even on a wide monitor. Explicit fit uses all available space.
    const column = avail / (this.side ? 2 : 1);
    const width = this.zoom === 'auto' ? Math.min(column, 884) : column;
    return Math.min(2.5, Math.max(0.25, width / maxW));
  }

  _applyScale() {
    this.scale = this._computeScale();
    this.onScale?.(this.scale);
    for (const p of this.pages) {
      p.el.style.width = Math.floor(p.width * this.scale) + 'px';
      p.el.style.height = Math.floor(p.height * this.scale) + 'px';
      p.el.style.setProperty('--scale-factor', String(this.scale));
      p.side.style.width = Math.floor(p.width * this.scale) + 'px';
      p.side.style.height = '';
      p.side.style.minHeight = Math.floor(p.height * this.scale) + 'px';
      p.side.style.fontSize = Math.max(10.5, Math.min(15, p.width * this.scale * 0.0205)).toFixed(1) + 'px';
    }
  }

  // Translation rows may be taller than the original. Keep the same point on the
  // current page when switching layouts, even if earlier rows change height.
  readingPoint() {
    const page = this.pages[this.current - 1];
    if (!page) return null;
    const offset = this.container.scrollTop + this.container.clientHeight * 0.4 - page.el.offsetTop;
    return { page, fraction: Math.min(1, Math.max(0, offset / page.el.offsetHeight)) };
  }

  restorePosition(page, fraction) {
    const p = this.pages[page - 1];
    if (!p) return;
    this.current = page;
    if (!Number.isFinite(fraction)) this.goTo(page);
    else this.container.scrollTop = p.el.offsetTop + p.el.offsetHeight * Math.min(1, Math.max(0, fraction))
      - this.container.clientHeight * 0.4;
  }

  _relayout(point = this.readingPoint()) {
    for (const p of this.pages) this._clearPage(p);
    this._applyScale();
    if (this.side) this.refreshSide();
    if (point) {
      const el = point.page.el;
      this.container.scrollTop = el.offsetTop + el.offsetHeight * point.fraction - this.container.clientHeight * 0.4;
    }
    this._trackPage();
    this._scheduleRecycle();
    for (const p of this.pages) if (this._visible(p.el)) this._render(p.num);
  }

  _visible(el) {
    const r = el.getBoundingClientRect(), c = this.container.getBoundingClientRect();
    return r.bottom > c.top - 900 && r.top < c.bottom + 900;
  }

  _clearPage(p) {
    if (p.task) { try { p.task.cancel(); } catch {} p.task = null; }
    p.rendered = false;
    p.el.querySelectorAll('canvas').forEach(c => { c.width = 0; c.height = 0; c.remove(); });
    p.el.querySelectorAll('.textLayer, .pdf-hl, .pdf-marker, .pdf-search-hit, .zh-src').forEach(n => n.remove());
    p.el.classList.add('loading');
  }

  _scheduleRecycle() {
    clearTimeout(this._recycleT);
    this._recycleT = setTimeout(() => {
      this._recycleT = null;
      if (!this.destroyed) this._recycleOffscreen();
    }, RECYCLE_DEBOUNCE_MS);
  }

  // Release high-DPI <canvas> and .textLayer DOM for pages beyond ±4 of the currently visible page range,
  // while preserving cached this.texts[num] and this.lines[num].
  _recycleOffscreen() {
    if (this.destroyed || !this.pages.length) return;
    const c = this.container.getBoundingClientRect();
    let minVis = Infinity, maxVis = -Infinity;
    for (const p of this.pages) {
      const r = p.row.getBoundingClientRect();
      if (r.bottom >= c.top && r.top <= c.bottom) {
        if (p.num < minVis) minVis = p.num;
        if (p.num > maxVis) maxVis = p.num;
      }
    }
    if (minVis === Infinity) { minVis = this.current; maxVis = this.current; }

    for (const p of this.pages) {
      if (p.num < minVis - RECYCLE_BUFFER_PAGES || p.num > maxVis + RECYCLE_BUFFER_PAGES) {
        if (!p.rendered && !p.task) continue;
        this._clearPage(p);
      } else if (!p.rendered && !p.task && this._visible(p.el)) {
        this._render(p.num);
      }
    }
  }

  _cacheTextAndLines(num, tc, p) {
    if (this.lines[num] && this.texts[num] != null) return;
    const rawLines = linesFromContent(tc, p);
    const ordered = orderLinesForReading(rawLines, { pageWidth: p.width }).lines;
    this.lines[num] = ordered;
    this.texts[num] = ordered.length
      ? ordered.map(l => l.text).join('\n')
      : tc.items.map(it => it.str + (it.hasEOL ? '\n' : '')).join('');
  }

  async _render(num) {
    const p = this.pages[num - 1];
    if (!p || p.rendered || p.task || this.destroyed) return;
    const vp = p.proxy.getViewport({ scale: this.scale });
    const canvas = document.createElement('canvas');
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.floor(vp.width * ratio);
    canvas.height = Math.floor(vp.height * ratio);
    canvas.style.width = Math.floor(vp.width) + 'px';
    canvas.style.height = Math.floor(vp.height) + 'px';
    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    const task = p.proxy.render({ canvasContext: ctx, viewport: vp, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null });
    p.task = task;
    try {
      await task.promise;
    } catch (err) {
      if (p.task === task) p.task = null;
      canvas.width = 0; canvas.height = 0;
      return; // cancelled or failed; a later layout pass retries
    }
    if (this.destroyed || p.task !== task) { canvas.width = 0; canvas.height = 0; return; }
    // Keep the task identity until text layout completes. Zoom/recycling may supersede it.
    p.el.prepend(canvas);
    p.el.classList.remove('loading');
    const textLayerDiv = document.createElement('div');
    textLayerDiv.className = 'textLayer';
    p.el.append(textLayerDiv);
    try {
      const textContent = await p.proxy.getTextContent();
      if (this.destroyed || p.task !== task) return;
      this._cacheTextAndLines(num, textContent, p);
      // Prefer embedded loaded fonts so selection widths align with painted glyphs.
      for (const [name, style] of Object.entries(textContent.styles || {})) {
        if (style && style.fontFamily && !String(style.fontFamily).includes(name)) style.fontFamily = name + ', ' + style.fontFamily;
      }
      const layer = new pdfjsLib.TextLayer({ textContentSource: textContent, container: textLayerDiv, viewport: vp });
      await layer.render();
      if (this.destroyed || p.task !== task) return;
      const end = document.createElement('div');
      end.className = 'endOfContent';
      textLayerDiv.append(end);
    } catch (err) {
      console.warn('text layer failed on page', num, err);
    }
    if (this.destroyed || p.task !== task) return;
    p.task = null;
    p.rendered = true;
    try { this._inkFit(p, canvas); } catch (err) { console.warn('ink fit skipped', err); }
    this._drawHighlights(p);
    this._drawSearchHits(p);
    this._drawMarkers(p);
    this._renderSide(p);
    if (this.onRendered) this.onRendered(num);
  }

  // Widen line-final runs so their right edge meets the rightmost ink on the canvas.
  _inkFit(p, canvas) {
    const spans = Array.from(p.el.querySelectorAll('.textLayer span')).filter(s => s.textContent.trim().length >= 12);
    if (!spans.length) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const pr = p.el.getBoundingClientRect();
    if (!pr.width) return;
    const dpr = canvas.width / pr.width;
    const rects = spans.map(s => s.getBoundingClientRect());
    let adjusted = 0;
    for (let i = 0; i < spans.length; i++) {
      const s = spans[i], r = rects[i];
      if (r.width < 60 || r.height < 4) continue;
      const tf = s.style.transform || '';
      if (tf && !/^scaleX\([\d.]+\)$/.test(tf)) continue;
      const next = rects.some((o, j) => j !== i && Math.abs(o.top - r.top) < r.height * 0.5 && o.left >= r.right - 2 && o.left < r.right + 40);
      if (next) continue;
      const window = Math.min(14, Math.max(6, r.width * 0.03));
      const x0 = Math.max(0, Math.floor((r.right - pr.left - 2) * dpr)), x1 = Math.min(canvas.width, Math.ceil((r.right - pr.left + window) * dpr));
      const y0 = Math.max(0, Math.floor((r.top - pr.top + r.height * 0.15) * dpr)), y1 = Math.min(canvas.height, Math.ceil((r.bottom - pr.top - r.height * 0.1) * dpr));
      if (x1 - x0 < 2 || y1 - y0 < 2) continue;
      const img = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
      const w = x1 - x0;
      let maxX = -1, hasInkAtStart = false;
      for (let y = 0; y < y1 - y0; y++) {
        for (let x = 0; x < w; x++) {
          const k = (y * w + x) * 4;
          const lum = 0.299 * img[k] + 0.587 * img[k + 1] + 0.114 * img[k + 2];
          if (lum < 160) { if (x > maxX) maxX = x; if (x <= 2 * dpr + 1) hasInkAtStart = true; }
        }
      }
      if (maxX < 0 || !hasInkAtStart) continue;
      const inkRight = (x0 + maxX + 1) / dpr + pr.left;
      const delta = inkRight - r.right;
      if (delta < 0.5 || delta > window) continue;
      const cur = Number((/scaleX\(([\d.]+)\)/.exec(tf) || [])[1] || 1);
      const factor = (r.width + delta) / r.width;
      if (factor > 1.06) continue;
      s.style.transform = 'scaleX(' + (cur * factor).toFixed(5) + ')';
      adjusted++;
    }
    return adjusted;
  }

  pageText(num) { return this.texts[num] || ''; }

  async ensurePageText(num) {
    if (this.texts[num] != null) return this.texts[num];
    const p = this.pages[num - 1];
    if (!p) return '';
    const tc = await p.proxy.getTextContent();
    this._cacheTextAndLines(num, tc, p);
    return this.texts[num];
  }

  // Text lines with geometry (page points, y = top), ordered in reading order.
  pageLines(num) { return this.lines[num] || []; }
  async ensurePageLines(num) { if (!this.lines[num]) await this.ensurePageText(num); return this.lines[num] || []; }

  // Read embedded PDF outline bookmarks and resolve their destination page numbers.
  async getOutlineItems() {
    if (!this.doc) return [];
    let rawOutline = null;
    try { rawOutline = await this.doc.getOutline(); } catch { return []; }
    if (!Array.isArray(rawOutline) || !rawOutline.length) return [];

    const out = [];
    const walk = async (nodes, level) => {
      for (const node of nodes) {
        if (!node) continue;
        const title = String(node.title || '').replace(/\s+/g, ' ').trim();
        let page = null, yRatio = 0;
        try {
          let dest = node.dest;
          if (typeof dest === 'string') dest = await this.doc.getDestination(dest);
          if (Array.isArray(dest) && dest.length > 0) {
            const ref = dest[0];
            if (typeof ref === 'number') page = ref + 1;
            else if (ref && typeof ref === 'object') page = (await this.doc.getPageIndex(ref)) + 1;
            const y = ['FitH', 'FitBH'].includes(dest[1]?.name) ? dest[2] : dest[3];
            if (page && this.pages[page - 1] && typeof y === 'number') {
              const p = this.pages[page - 1];
              const [, vy] = p.vp1.convertToViewportPoint(typeof dest[2] === 'number' ? dest[2] : 0, y);
              if (Number.isFinite(vy) && p.height > 0) yRatio = Math.max(0, Math.min(0.95, vy / p.height));
            }
          }
        } catch { /* unresolvable bookmark */ }
        if (title && page && page >= 1 && page <= this.pages.length) {
          out.push({ title, page, yRatio, level });
        }
        if (Array.isArray(node.items) && node.items.length) await walk(node.items, Math.min(4, level + 1));
      }
    };
    await walk(rawOutline, 0);
    return out;
  }

  // A side column next to every page (used for the translation), filled by render(num, el, page).
  setSide(render) { this.sideRender = render; }
  showSide(on) {
    on = !!on;
    if (on === this.side) { if (on) this.refreshSide(); return; }
    const point = this.readingPoint();
    this.side = on;
    if (this.wrap) this.wrap.classList.toggle('with-side', on);
    for (const p of this.pages) p.side.hidden = !on;
    this._relayout(point);
  }
  refreshSide(nums = null) {
    for (const p of this.pages) if ((p.rendered || this.side) && (!nums || nums.includes(p.num))) this._renderSide(p);
  }
  _renderSide(p) {
    if (!this.side || !this.sideRender) return;
    try { this.sideRender(p.num, p.side, p); } catch (err) { console.warn('side render failed', err); }
  }

  // Text of every page, extracted on demand and cached.
  async allText() {
    if (this.fullText) return this.fullText;
    const parts = [];
    for (let n = 1; n <= this.pages.length; n++) {
      if (this.destroyed) return '';
      const t = (await this.ensurePageText(n)).replace(/[ \t]+\n/g, '\n').trim();
      if (t) parts.push('[第 ' + n + ' 页]\n' + t);
    }
    this.fullText = parts.join('\n\n');
    return this.fullText;
  }

  async _renderOffscreen(num, scale) {
    const p = this.pages[num - 1];
    if (!p) return null;
    const vp = p.proxy.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
    await p.proxy.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport: vp }).promise;
    return canvas;
  }

  // Crop a region (normalized page coordinates) to a PNG data URL, unaffected by CSS dark-page filters.
  async renderRegion(num, rect, { targetWidth = 1200 } = {}) {
    const p = this.pages[num - 1];
    if (!p) return null;
    const scale = Math.min(4, Math.max(1.5, targetWidth / Math.max(1, p.width * rect.w)));
    const canvas = await this._renderOffscreen(num, scale);
    if (!canvas) return null;
    const sx = Math.max(0, Math.floor(rect.x * canvas.width)), sy = Math.max(0, Math.floor(rect.y * canvas.height));
    const sw = Math.max(1, Math.min(canvas.width - sx, Math.ceil(rect.w * canvas.width))), sh = Math.max(1, Math.min(canvas.height - sy, Math.ceil(rect.h * canvas.height)));
    const out = document.createElement('canvas'); out.width = sw; out.height = sh;
    out.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
    canvas.width = 0; canvas.height = 0;
    const url = out.toDataURL('image/png');
    out.width = 0; out.height = 0;
    return url;
  }

  // Whole page as a JPEG data URL (for "send page images with whole-paper questions").
  async renderPageImage(num, { maxWidth = 1100, quality = 0.72 } = {}) {
    const p = this.pages[num - 1];
    if (!p) return null;
    const canvas = await this._renderOffscreen(num, Math.min(2, maxWidth / p.width));
    if (!canvas) return null;
    const url = canvas.toDataURL('image/jpeg', quality);
    canvas.width = 0; canvas.height = 0;
    return url;
  }

  setZoom(zoom) {
    this.zoom = zoom;
    this._relayout();
  }

  zoomStep(dir) {
    const cur = this.scale;
    const steps = [0.5, 0.65, 0.8, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2, 2.5];
    const next = dir > 0 ? steps.find(s => s > cur + 0.01) : [...steps].reverse().find(s => s < cur - 0.01);
    if (!next) return;
    this.setZoom(next);
  }

  goTo(num, yRatio = 0) {
    const p = this.pages[num - 1];
    if (!p) return;
    const maxOffset = Math.max(0, p.el.offsetHeight - this.container.clientHeight * 0.4);
    const offset = Math.min(maxOffset, Math.max(0, yRatio * p.el.offsetHeight - 28));
    this.container.scrollTop = Math.max(0, p.el.offsetTop + offset - 8);
    if (!p.rendered && !p.task) this._render(p.num);
  }

  _trackPage() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = null;
      if (this.destroyed || !this.pages.length) return;
      const c = this.container.getBoundingClientRect();
      const mid = c.top + c.height * 0.4;
      let best = 1, bestDist = Infinity;
      for (const p of this.pages) {
        const r = p.row.getBoundingClientRect();
        if (r.bottom < c.top || r.top > c.bottom) continue;
        const d = Math.max(0, r.top - mid, mid - r.bottom);
        if (d < bestDist) { bestDist = d; best = p.num; }
      }
      if (best !== this.current) { this.current = best; if (this.onPageChange) this.onPageChange(best); }
    });
  }

  setHighlights(notes) {
    this.notes = (notes || []).filter(n => n.anchor && n.anchor.kind === 'pdf');
    for (const p of this.pages) if (p.rendered) this._drawHighlights(p);
  }

  setSearchHits(hits, activeIndex = -1) {
    this.searchHits = hits || [];
    this.activeSearchIndex = activeIndex;
    for (const p of this.pages) if (p.rendered) this._drawSearchHits(p);
  }

  _drawSearchHits(p) {
    p.el.querySelectorAll('.pdf-search-hit').forEach(n => n.remove());
    if (!this.searchHits.length) return;
    for (let i = 0; i < this.searchHits.length; i++) {
      const h = this.searchHits[i];
      if (h.page !== p.num || !h.rect) continue;
      const d = document.createElement('div');
      d.className = 'pdf-search-hit' + (i === this.activeSearchIndex ? ' active' : '');
      d.style.left = (h.rect.x * 100) + '%';
      d.style.top = (h.rect.y * 100) + '%';
      d.style.width = (h.rect.w * 100) + '%';
      d.style.height = (h.rect.h * 100) + '%';
      p.el.append(d);
    }
  }

  setMarkers(items) {
    this.markers = (items || []).filter(m => m && m.page && typeof m.y === 'number' && typeof m.x === 'number');
    for (const p of this.pages) if (p.rendered) this._drawMarkers(p);
  }

  _drawMarkers(p) {
    p.el.querySelectorAll('.pdf-marker').forEach(n => n.remove());
    const items = (this.markers || []).filter(m => m.page === p.num).sort((a, b) => a.y - b.y || a.x - b.x);
    const groups = [];
    for (const m of items) {
      // Notes share a margin lane. Combine nearby lines at the current zoom.
      const g = groups.find(g => Math.abs(m.y - g.y) * p.el.offsetHeight < 22);
      if (g) { g.items.push(m); continue; }
      groups.push({ y: m.y, items: [m] });
    }
    for (const g of groups) {
      const el = document.createElement('button');
      el.className = 'pdf-marker note';
      el.dataset.ids = g.items.map(m => m.id).join(',');
      el.style.top = (g.y * 100) + '%';
      el.title = g.items.map(m => m.title).join('\n');
      el.setAttribute('aria-label', el.title);
      if (g.items.length > 1) el.textContent = g.items.length;
      else el.innerHTML = String(icon('note', 13));
      p.el.append(el);
    }
  }

  _drawHighlights(p) {
    p.el.querySelectorAll('.pdf-hl').forEach(n => n.remove());
    for (const n of this.notes) {
      let rects = null;
      if (n.anchor.page === p.num) rects = n.anchor.rects || [];
      else if (Array.isArray(n.anchor.extraPages)) {
        const ep = n.anchor.extraPages.find(x => x.page === p.num);
        if (ep) rects = ep.rects || [];
      }
      if (!rects || !rects.length) continue;
      const colorCls = 'hl-' + (n.color || 'yellow');
      const cls = ['pdf-hl', n.type === 'highlight' ? '' : n.type, colorCls].filter(Boolean).join(' ');
      for (const r of rects) {
        const d = document.createElement('div');
        d.className = cls;
        d.dataset.note = n.id;
        d.title = n.text ? n.text.slice(0, 120) : '高亮';
        d.style.left = (r.x * 100) + '%';
        d.style.top = (r.y * 100) + '%';
        d.style.width = (r.w * 100) + '%';
        d.style.height = (r.h * 100) + '%';
        p.el.append(d);
      }
    }
  }

  // Scroll a note's first rect into view.
  showAnchor(anchor) {
    if (!anchor || anchor.kind !== 'pdf') return false;
    const p = this.pages[anchor.page - 1];
    if (!p) return false;
    const rect = (anchor.rects || [])[0];
    const y = p.el.offsetTop + (rect ? rect.y * p.el.offsetHeight : 0);
    this.container.scrollTop = Math.max(0, y - this.container.clientHeight * 0.4);
    if (rect && this.container.scrollWidth > this.container.clientWidth) {
      const x = p.el.offsetLeft + rect.x * p.el.offsetWidth;
      this.container.scrollLeft = Math.max(0, x - this.container.clientWidth * 0.2);
    }
    if (!p.rendered && !p.task) this._render(p.num);
    return true;
  }

  _extractPageRects(range, pageEl) {
    const pr = pageEl.getBoundingClientRect();
    if (!pr.width || !pr.height) return [];
    const rects = [];
    for (const r of range.getClientRects()) {
      if (r.width < 1 || r.height < 1 || r.height >= pr.height) continue;
      if (r.bottom < pr.top || r.top > pr.bottom || r.right < pr.left || r.left > pr.right) continue;
      const x = (Math.max(r.left, pr.left) - pr.left) / pr.width;
      const y = (Math.max(r.top, pr.top) - pr.top) / pr.height;
      const w = (Math.min(r.right, pr.right) - Math.max(r.left, pr.left)) / pr.width;
      const h = (Math.min(r.bottom, pr.bottom) - Math.max(r.top, pr.top)) / pr.height;
      if (w <= 0 || h <= 0) continue;
      const last = rects[rects.length - 1];
      if (last && Math.abs(last.y - y) < 0.002 && Math.abs(last.h - h) < 0.002 && x >= last.x && x <= last.x + last.w + 0.01) {
        last.w = Math.max(last.w, x + w - last.x);
        continue;
      }
      rects.push({ x, y, w, h });
    }
    return rects;
  }

  // Build selection info from the current DOM selection, supporting selections across adjacent pages
  // without capturing side-column translations or page-number badges.
  selectionInfo() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const startEl = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    const endEl = range.endContainer.nodeType === 1 ? range.endContainer : range.endContainer.parentElement;
    const startPageEl = startEl && startEl.closest('.pdf-page');
    const endPageEl = endEl && endEl.closest('.pdf-page');
    if (!this.container.contains(startPageEl) || !this.container.contains(endPageEl)) return null;
    const pStart = Number(startPageEl.dataset.page);
    const pEnd = Number(endPageEl.dataset.page);
    const parts = [];
    for (let k = pStart; k <= pEnd; k++) {
      const page = this.pages[k - 1];
      const layer = page.el.querySelector('.textLayer');
      if (!layer || !range.intersectsNode(layer)) continue;
      const sub = document.createRange();
      sub.selectNodeContents(layer);
      if (layer.contains(range.startContainer)) sub.setStart(range.startContainer, range.startOffset);
      if (layer.contains(range.endContainer)) sub.setEnd(range.endContainer, range.endOffset);

      // Range.toString() drops PDF.js line breaks. Keep them for words split across lines.
      const fragment = sub.cloneContents();
      fragment.querySelectorAll('br').forEach(br => br.replaceWith(' '));
      const text = fragment.textContent.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const rects = this._extractPageRects(sub, page.el);
      parts.push({ page: k, text, rects, bounding: sub.getBoundingClientRect() });
    }

    if (!parts.length) return null;
    const rawCombined = parts.map(pt => pt.text).filter(Boolean).join(' ');
    const quote = dehyphenate(rawCombined).replace(/\s+/g, ' ').trim();
    if (!quote) return null;

    const primary = parts[0];
    const lastPart = parts[parts.length - 1];
    const extraPages = parts.slice(1).filter(pt => pt.rects.length > 0).map(pt => ({ page: pt.page, rects: pt.rects }));
    const combinedPageText = dehyphenate(parts.map(pt => this.texts[pt.page] || '').filter(Boolean).join('\n'));
    const bounding = primary.bounding.top >= 56 ? primary.bounding : lastPart.bounding;

    return {
      page: primary.page,
      endPage: lastPart.page !== primary.page ? lastPart.page : null,
      quote,
      rects: primary.rects,
      extraPages,
      bounding,
      pageText: combinedPageText,
    };
  }

  destroy() {
    this.destroyed = true;
    if (this.observer) this.observer.disconnect();
    this.container.removeEventListener('scroll', this._onScroll);
    window.removeEventListener('resize', this._onResize);
    if (this.ro) { this.ro.disconnect(); this.ro = null; }
    clearTimeout(this._roT);
    clearTimeout(this._recycleT);
    if (this._raf) { cancelAnimationFrame(this._raf); this._raf = null; }
    for (const p of this.pages) this._clearPage(p);
    if (this.loadingTask) this.loadingTask.destroy().catch(() => {});
    this.pages = [];
    this.container.innerHTML = '';
  }
}

// Group text items into lines with positions in page points (origin top-left, y = line top).
export function linesFromContent(tc, p) {
  const vp = p.vp1 || p.proxy.getViewport({ scale: 1 });
  return linesFromItems(tc.items, (tx, ty) => vp.convertToViewportPoint(tx, ty));
}
