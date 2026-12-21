// PDF & identifier import: validation, SHA-256 / arXiv / DOI dedup, local PDF first-page
// metadata parsing via vendored PDF.js, arXiv PDF proxy download with static fallback,
// and silent background metadata enrichment.
import { store } from '../state/store.js';
import { dbPut, dbDelete } from '../state/db.js';
import { newPaper } from '../state/schema.js';
import { $, html, render, modal, closeModal, toast } from './dom.js';
import {
  parseIdentifier,
  normalizeDoi,
  normalizeArxivId,
  sameArxivId,
  cleanFileTitle,
  extractLocalPdfMeta,
  suggestCategory,
  fetchMetadata,
} from '../domain/metadata.js';

const MAX_SIZE = 120 * 1024 * 1024;

let pdfjsPromise = null;
async function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('../../vendor/pdfjs/pdf.min.mjs').then(mod => {
      if (!mod.GlobalWorkerOptions.workerSrc) {
        mod.GlobalWorkerOptions.workerSrc = new URL('../../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
      }
      return mod;
    });
  }
  return pdfjsPromise;
}

async function sha256(buffer) {
  if (globalThis.crypto && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  // Plain-http deployments have no crypto.subtle (not a secure context); use the JS implementation.
  const { sha256Hex } = await import('../domain/sha256.js');
  return sha256Hex(new Uint8Array(buffer));
}

function isPdfBuffer(bytes) {
  if (!bytes || bytes.byteLength < 5) return false;
  const head = new TextDecoder().decode(bytes.slice(0, 5));
  return head === '%PDF-';
}

function paperArxivId(p) {
  if (!p) return '';
  if (p.arxivId) return p.arxivId;
  const parsed = p.url ? parseIdentifier(p.url) : null;
  return parsed && parsed.type === 'arxiv' ? parsed.id : '';
}

export function findExistingPaperByMeta(papers, { arxivId = '', doi = '' } = {}) {
  const normDoi = normalizeDoi(doi);
  const normArxiv = normalizeArxivId(arxivId);
  for (const p of papers || []) {
    if (!p || p.demo) continue;
    if (normArxiv && sameArxivId(paperArxivId(p), normArxiv)) return p;
    if (normDoi && p.doi && normalizeDoi(p.doi) === normDoi) return p;
  }
  return null;
}

async function readLocalPdfMeta(bytes, fileName) {
  try {
    const pdfjsLib = await loadPdfjs();
    const task = pdfjsLib.getDocument({ data: new Uint8Array(bytes.slice(0)) });
    const doc = await task.promise;
    try {
      const metaRes = await doc.getMetadata().catch(() => null);
      const info = (metaRes && metaRes.info) || {};
      let firstPageItems = [];
      let pageHeight = 0;
      if (doc.numPages >= 1) {
        const page1 = await doc.getPage(1);
        const vp = page1.getViewport({ scale: 1 });
        pageHeight = vp.height;
        const tc = await page1.getTextContent();
        firstPageItems = (tc && tc.items) || [];
      }
      return extractLocalPdfMeta({ info, firstPageItems, fileName, pageHeight });
    } finally {
      try { await doc.destroy(); } catch {}
    }
  } catch (err) {
    console.warn('Local PDF metadata parse skipped:', err);
    return extractLocalPdfMeta({ info: {}, firstPageItems: [], fileName });
  }
}

function withTimeoutSignal(ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, clear: () => clearTimeout(timer) };
}

async function fetchArxivPdfBytes(arxivId) {
  const { signal, clear } = withTimeoutSignal(45000);
  try {
    const res = await fetch('/api/arxiv/pdf?id=' + encodeURIComponent(arxivId), { signal });
    if (!res.ok) return null;
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength > MAX_SIZE || !isPdfBuffer(bytes)) return null;
    return bytes;
  } catch {
    return null;
  } finally {
    clear();
  }
}

function applyMissingMeta(target, meta, snap = null) {
  const canReplace = (cur, initial) => !cur || (snap && cur === initial);
  if (meta.title && canReplace(target.title, snap && snap.title)) target.title = meta.title;
  if (meta.authors && canReplace(target.authors, snap && snap.authors)) target.authors = meta.authors;
  if (meta.year && canReplace(target.year, snap && snap.year)) target.year = meta.year;
  if (meta.venue && (!target.venue || target.venue === 'arXiv' || (snap && target.venue === snap.venue))) {
    if (meta.venue !== 'arXiv' || !target.venue) target.venue = meta.venue;
  }
  if (meta.abstract && (!target.abstract || (snap && target.abstract === snap.abstract && meta.abstract.length >= target.abstract.length))) {
    target.abstract = meta.abstract;
  }
  if (meta.doi && !target.doi) {
    const normDoi = normalizeDoi(meta.doi);
    if (normDoi && !store.state.papers.some(x => x.id !== target.id && normalizeDoi(x.doi) === normDoi)) {
      target.doi = normDoi;
    }
  }
  if (meta.arxivId && !target.arxivId) target.arxivId = meta.arxivId;
  if (meta.primaryCategory && !target.primaryCategory) target.primaryCategory = meta.primaryCategory;
  if (meta.url && !target.url) target.url = meta.url;

  const suggested = suggestCategory({
    title: target.title,
    abstract: target.abstract,
    venue: target.venue,
    primaryCategory: target.primaryCategory || meta.primaryCategory || '',
  });
  if (suggested !== '未分类' && (target.category === '未分类' || (snap && target.category === snap.category))) {
    target.category = suggested;
  }
}

async function enrichPaperSilently(paperId, snap) {
  const p0 = store.state.papers.find(x => x.id === paperId);
  if (!p0) return;
  const arxivId = paperArxivId(p0);
  const doi = normalizeDoi(p0.doi);
  if (!arxivId && !doi) return;

  const { signal, clear } = withTimeoutSignal(12000);
  try {
    const primaryTarget = arxivId ? { type: 'arxiv', id: arxivId } : { type: 'doi', id: doi };
    const meta = await fetchMetadata(primaryTarget, { signal });
    // If arXiv paper also has a published non-arXiv DOI without journal_ref, try Crossref briefly for venue
    const pubDoi = normalizeDoi(meta.doi || doi);
    if (arxivId && pubDoi && !pubDoi.startsWith('10.48550/') && (!meta.venue || meta.venue === 'arXiv')) {
      const sub = withTimeoutSignal(6000);
      try {
        const cr = await fetchMetadata({ type: 'doi', id: pubDoi }, { signal: sub.signal });
        if (cr && cr.venue) meta.venue = cr.venue;
        if (cr && cr.year && !meta.year) meta.year = cr.year;
      } catch {} finally {
        sub.clear();
      }
    }
    const target = store.state.papers.find(x => x.id === paperId);
    if (!target) return;
    applyMissingMeta(target, meta, snap);
    if (store.save().ok) {
      if (typeof document !== 'undefined' && store.state.current.paperId === target.id) {
        const rt = document.getElementById('rTitle');
        if (rt && rt.firstChild && rt.firstChild.nodeType === 3) rt.firstChild.nodeValue = target.title;
      }
      store.notify('metadata-enriched', target.id);
    }
  } catch {
    // Offline or network restricted: never disrupt local PDF reading.
  } finally {
    clear();
  }
}

export async function importFiles(fileList, { open = true } = {}) {
  const files = Array.from(fileList || []).filter(Boolean);
  if (!files.length) return [];
  const imported = [];
  for (const file of files) {
    try {
      if (file.size > MAX_SIZE) { toast(`${file.name}：超过 120 MB，未导入`, { type: 'error' }); continue; }
      const head = new TextDecoder().decode(await file.slice(0, 5).arrayBuffer());
      if (head !== '%PDF-') { toast(`${file.name}：不是有效的 PDF`, { type: 'error' }); continue; }
      const bytes = await file.arrayBuffer();
      const hash = await sha256(bytes);

      // 1. Exact SHA-256 file match
      const dup = store.state.papers.find(p => p.hash === hash);
      if (dup) {
        if (!dup.hasPdf) {
          await dbPut(dup.id, file);
          dup.hasPdf = true; dup.fileName = file.name; dup.size = file.size; dup.readerView = 'pdf';
          store.save();
          toast(`已把 PDF 重新关联到「${dup.title}」`, { type: 'ok' });
        } else toast(`「${dup.title}」已在库中，未重复导入`);
        imported.push(dup); continue;
      }

      // 2. Parse PDF Info dictionary + page 1 layout
      const localMeta = await readLocalPdfMeta(bytes, file.name);

      // 3. Associate with existing metadata-only record (hasPdf: false) sharing the same arXiv ID or DOI
      const pending = findExistingPaperByMeta(
        store.state.papers.filter(p => !p.demo && !p.hasPdf),
        { arxivId: localMeta.arxivId, doi: localMeta.doi },
      );
      if (pending) {
        const backup = { ...pending };
        await dbPut(pending.id, file);
        pending.hasPdf = true;
        pending.hash = hash;
        pending.fileName = file.name;
        pending.size = file.size;
        pending.readerView = 'pdf';
        applyMissingMeta(pending, {
          ...localMeta,
          url: localMeta.arxivId ? `https://arxiv.org/abs/${localMeta.arxivId}` : (localMeta.doi ? `https://doi.org/${localMeta.doi}` : ''),
        });
        const r = store.save();
        if (!r.ok) {
          Object.assign(pending, backup);
          await dbDelete(pending.id).catch(() => {});
          toast(`${file.name}：记录保存失败（${r.error && r.error.name === 'QuotaExceededError' ? '浏览器存储空间不足' : '浏览器存储不可用'}），已回滚`, { type: 'error' });
          continue;
        }
        toast(`已将 PDF 自动关联到「${pending.title}」`, { type: 'ok' });
        if (!pending.authors || !pending.abstract || !pending.year || !pending.venue) {
          enrichPaperSilently(pending.id, null);
        }
        imported.push(pending);
        continue;
      }

      // 4. Create a fresh paper record pre-filled with extracted metadata
      const url = localMeta.arxivId
        ? `https://arxiv.org/abs/${localMeta.arxivId}`
        : (localMeta.doi ? `https://doi.org/${localMeta.doi}` : '');
      const paper = newPaper({
        title: localMeta.title || cleanFileTitle(file.name),
        authors: localMeta.authors || '',
        year: localMeta.year || '',
        venue: localMeta.venue || '',
        doi: localMeta.doi || '',
        arxivId: localMeta.arxivId || '',
        abstract: localMeta.abstract || '',
        url,
        category: localMeta.category || '未分类',
        fileName: file.name,
        size: file.size,
        hash,
        hasPdf: true,
        status: 'inbox',
        readerView: 'pdf',
      });
      await dbPut(paper.id, file);
      store.state.papers.push(paper);
      const r = store.save();
      if (!r.ok) {
        store.state.papers = store.state.papers.filter(p => p.id !== paper.id);
        await dbDelete(paper.id).catch(() => {});
        toast(`${file.name}：记录保存失败（${r.error && r.error.name === 'QuotaExceededError' ? '浏览器存储空间不足' : '浏览器存储不可用'}），已回滚`, { type: 'error' });
        continue;
      }
      imported.push(paper);
      toast(`已导入「${paper.title}」`, { type: 'ok' });

      if (paper.arxivId || paper.doi) {
        enrichPaperSilently(paper.id, {
          title: paper.title,
          authors: paper.authors,
          year: paper.year,
          venue: paper.venue,
          abstract: paper.abstract,
          category: paper.category,
        });
      }
    } catch (err) {
      console.error(err);
      toast(`${file.name}：导入失败，${err && err.message ? err.message : '浏览器文件存储不可用'}`, { type: 'error' });
    }
  }
  if (open && imported.length) location.hash = '#/read/' + imported[0].id;
  return imported;
}

export function importByIdentifierModal(onDone = null) {
  let activeAbort = null;
  const dlg = modal({
    title: 'arXiv / DOI 一键导入',
    onClose: () => { if (activeAbort) activeAbort.abort(); },
    body: html`<form id="idImportForm">
      <div class="field">
        <label>arXiv 链接 / 编号 或 DOI</label>
        <input name="identifier" placeholder="例如 2412.01234、arXiv:2412.01234v2、https://arxiv.org/abs/... 或 10.1109/..." required autocomplete="off">
        <div class="hint">自动获取标题、作者、年份、出处、摘要并推荐学科分类；arXiv 论文会自动尝试下载 PDF。</div>
      </div>
      <div id="idImportStatus"></div>
      <div class="modal-actions">
        <button type="button" class="btn" data-cancel>取消</button>
        <button type="submit" class="btn btn-primary" id="idImportSubmit">获取并导入</button>
      </div>
    </form>`,
  });

  const form = $('#idImportForm', dlg);
  const input = form.elements.identifier;
  const statusEl = $('#idImportStatus', dlg);
  const submitBtn = $('#idImportSubmit', dlg);
  form.querySelector('[data-cancel]').onclick = () => closeModal();
  setTimeout(() => input.focus(), 0);

  const showDuplicate = dup => {
    render(statusEl, html`<div class="note-banner" style="margin-bottom:8px">
      <div>库中已有相同文献：<b>${dup.title}</b>${dup.hasPdf ? '' : '（尚无本地 PDF）'}，未重复导入。</div>
      <div class="row" style="margin-top:8px">
        <button type="button" class="btn btn-sm btn-primary" data-open-dup="${dup.id}">打开该论文</button>
        ${!dup.hasPdf && (paperArxivId(dup) || dup.url) ? html`<a class="btn btn-sm" href="${paperArxivId(dup) ? 'https://arxiv.org/pdf/' + paperArxivId(dup) + '.pdf' : dup.url}" target="_blank" rel="noopener">打开原链接 ↗</a>` : ''}
      </div>
    </div>`);
    const openBtn = statusEl.querySelector('[data-open-dup]');
    if (openBtn) openBtn.onclick = () => { closeModal(); location.hash = '#/read/' + dup.id; };
    toast(`「${dup.title}」已在论文库中`);
  };

  const tryAttachArxivPdfToExisting = async (dup, arxivId, meta = null) => {
    render(statusEl, html`<div class="hint">库中已有「${dup.title}」（无本地 PDF），正在尝试自动下载 PDF…</div>`);
    const pdfBytes = await fetchArxivPdfBytes(arxivId);
    if (!pdfBytes) return false;
    const hash = await sha256(pdfBytes);
    const fileName = `${arxivId.replace(/\//g, '_')}.pdf`;
    const blob = new Blob([pdfBytes], { type: 'application/pdf' });
    await dbPut(dup.id, blob);
    dup.hasPdf = true;
    dup.hash = hash;
    dup.fileName = fileName;
    dup.size = pdfBytes.byteLength;
    dup.readerView = 'pdf';
    if (meta) applyMissingMeta(dup, meta);
    store.save();
    closeModal();
    toast(`已为「${dup.title}」下载并关联 PDF`, { type: 'ok' });
    if (onDone) onDone(dup);
    location.hash = '#/read/' + dup.id;
    return true;
  };

  form.onsubmit = async e => {
    e.preventDefault();
    const parsed = parseIdentifier(input.value);
    if (!parsed) {
      render(statusEl, html`<div class="danger-banner">无法识别该输入。请粘贴有效的 arXiv 链接/编号（如 2412.01234、cs/0501001）或 DOI（如 10.1109/...）。</div>`);
      input.focus();
      return;
    }

    // Pre-fetch duplicate check
    const preDup = findExistingPaperByMeta(
      store.state.papers,
      parsed.type === 'arxiv' ? { arxivId: parsed.id, doi: parsed.doi || '' } : { doi: parsed.id },
    );
    if (preDup) {
      if (!preDup.hasPdf && parsed.type === 'arxiv') {
        submitBtn.disabled = true;
        const attached = await tryAttachArxivPdfToExisting(preDup, parsed.id);
        submitBtn.disabled = false;
        if (attached) return;
      }
      showDuplicate(preDup);
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = '拉取中…';
    render(statusEl, html`<div class="hint">正在从 ${parsed.type === 'arxiv' ? 'arXiv' : 'Crossref'} 获取元数据…</div>`);

    const ctrl = new AbortController();
    activeAbort = ctrl;
    const timeout = setTimeout(() => ctrl.abort(), 18000);

    try {
      const meta = await fetchMetadata(parsed, { signal: ctrl.signal });
      clearTimeout(timeout);

      // Post-fetch duplicate check (e.g. arXiv entry returned a journal DOI already in library)
      const postDup = findExistingPaperByMeta(store.state.papers, { arxivId: meta.arxivId, doi: meta.doi });
      if (postDup) {
        if (!postDup.hasPdf && meta.arxivId) {
          const attached = await tryAttachArxivPdfToExisting(postDup, meta.arxivId, meta);
          if (attached) return;
        }
        applyMissingMeta(postDup, meta);
        store.save();
        if (onDone) onDone(postDup);
        showDuplicate(postDup);
        return;
      }

      // If arXiv paper, attempt downloading PDF via local /api/arxiv/pdf proxy
      if (meta.arxivId) {
        submitBtn.textContent = '下载 PDF 中…';
        render(statusEl, html`<div class="hint">已获取「${meta.title}」，正在下载 arXiv PDF…</div>`);
        const pdfBytes = await fetchArxivPdfBytes(meta.arxivId);
        if (pdfBytes) {
          const hash = await sha256(pdfBytes);
          const hashDup = store.state.papers.find(p => p.hash === hash);
          if (hashDup) {
            if (!hashDup.hasPdf) {
              await dbPut(hashDup.id, new Blob([pdfBytes], { type: 'application/pdf' }));
              hashDup.hasPdf = true;
              hashDup.readerView = 'pdf';
            }
            applyMissingMeta(hashDup, meta);
            store.save();
            closeModal();
            toast(`库中已有相同 PDF，已补全「${hashDup.title}」元数据`, { type: 'ok' });
            if (onDone) onDone(hashDup);
            location.hash = '#/read/' + hashDup.id;
            return;
          }

          const fileName = `${meta.arxivId.replace(/\//g, '_')}.pdf`;
          const paper = newPaper({
            title: meta.title,
            authors: meta.authors || '',
            year: meta.year || '',
            venue: meta.venue || 'arXiv',
            doi: meta.doi || '',
            arxivId: meta.arxivId,
            primaryCategory: meta.primaryCategory || '',
            abstract: meta.abstract || '',
            url: meta.url || `https://arxiv.org/abs/${meta.arxivId}`,
            category: meta.category || '未分类',
            fileName,
            size: pdfBytes.byteLength,
            hash,
            hasPdf: true,
            status: 'inbox',
            readerView: 'pdf',
          });
          await dbPut(paper.id, new Blob([pdfBytes], { type: 'application/pdf' }));
          store.state.papers.push(paper);
          const r = store.save();
          if (!r.ok) {
            store.state.papers = store.state.papers.filter(p => p.id !== paper.id);
            await dbDelete(paper.id).catch(() => {});
            throw new Error(r.error && r.error.name === 'QuotaExceededError' ? '浏览器存储空间不足' : '浏览器存储不可用');
          }
          closeModal();
          toast(`已导入并下载 PDF：「${paper.title}」`, { type: 'ok' });
          if (onDone) onDone(paper);
          location.hash = '#/read/' + paper.id;
          return;
        }
      }

      // Graceful degradation (pure static deployment without /api/arxiv/pdf, or DOI record without PDF)
      const paper = newPaper({
        title: meta.title,
        authors: meta.authors || '',
        year: meta.year || '',
        venue: meta.venue || '',
        doi: meta.doi || '',
        arxivId: meta.arxivId || '',
        primaryCategory: meta.primaryCategory || '',
        abstract: meta.abstract || '',
        url: meta.url || parsed.url || '',
        category: meta.category || '未分类',
        hasPdf: false,
        status: 'inbox',
        readerView: 'text',
      });
      store.state.papers.push(paper);
      const r = store.save();
      if (!r.ok) {
        store.state.papers = store.state.papers.filter(p => p.id !== paper.id);
        throw new Error(r.error && r.error.name === 'QuotaExceededError' ? '浏览器存储空间不足' : '浏览器存储不可用');
      }
      if (onDone) onDone(paper);
      toast(`已保存元数据：「${paper.title}」`, { type: 'ok' });

      const directPdfUrl = meta.pdfUrl || (paper.arxivId ? `https://arxiv.org/pdf/${paper.arxivId}.pdf` : '');
      const fallbackHint = paper.arxivId
        ? '当前无本地 PDF 下载代理（纯静态环境），已保存完整元数据。可点击打开原 PDF 下载后拖入窗口，系统将按 arXiv ID 自动关联到此记录。'
        : '已拉取并保存完整元数据（无本地 PDF）。从来源页面下载 PDF 后拖入窗口，系统将按 DOI 自动关联到此记录。';

      render(dlg.querySelector('.modal-body'), html`<div class="stack">
        <div class="ok-banner">已导入元数据：<b>${paper.title}</b></div>
        <div class="small muted">${[paper.authors, paper.year, paper.venue, paper.category].filter(Boolean).join(' · ')}</div>
        ${paper.abstract ? html`<div class="small muted clamp-3">${paper.abstract}</div>` : ''}
        <div class="note-banner">${fallbackHint}</div>
        <div class="modal-actions">
          ${directPdfUrl
            ? html`<a class="btn btn-primary" href="${directPdfUrl}" target="_blank" rel="noopener">打开原 PDF ↗</a>`
            : (paper.url ? html`<a class="btn btn-primary" href="${paper.url}" target="_blank" rel="noopener">打开来源链接 ↗</a>` : '')}
          <button type="button" class="btn" data-read-now>进入阅读页</button>
          <button type="button" class="btn" data-finish>完成</button>
        </div>
      </div>`);
      dlg.querySelector('[data-read-now]').onclick = () => { closeModal(); location.hash = '#/read/' + paper.id; };
      dlg.querySelector('[data-finish]').onclick = () => closeModal();
    } catch (err) {
      clearTimeout(timeout);
      const msg = err && err.name === 'AbortError'
        ? '请求超时，请检查网络连接后重试'
        : (err && err.message ? err.message : '拉取元数据失败');
      render(statusEl, html`<div class="danger-banner">${msg}</div>`);
    } finally {
      activeAbort = null;
      if (submitBtn.isConnected) {
        submitBtn.disabled = false;
        submitBtn.textContent = '获取并导入';
      }
    }
  };
}

export function initImport() {
  const input = document.getElementById('fileInput');
  document.getElementById('importBtn').onclick = () => input.click();
  input.onchange = async e => { const files = Array.from(e.target.files || []); e.target.value = ''; await importFiles(files); };
  let depth = 0;
  const overlay = document.getElementById('dropOverlay');
  document.addEventListener('dragenter', e => { if (hasFiles(e)) { depth++; overlay.hidden = false; } });
  document.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) overlay.hidden = true; });
  document.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
  document.addEventListener('drop', async e => {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; overlay.hidden = true;
    await importFiles(e.dataTransfer.files);
  });
}
function hasFiles(e) { return e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'); }
