// Network and file access live here. Metadata parsing is shared with the editor and tests.
import { store } from '../state/store.js';
import { dbPut, dbGet } from '../state/db.js';
import { newPaper } from '../state/schema.js';
import { $, html, render, modal, closeModal, toast } from './dom.js';
import {
  parseIdentifier, normalizeDoi, normalizeArxivId, sameArxivId, safeURL,
  parseArxivAtom, parseCrossrefWork, extractLocalPdfMeta, suggestCategory,
} from '../domain/metadata.js';

const MAX_SIZE = 120 * 1024 * 1024;

export async function fetchMetadata(parsed, signal) {
  const arxiv = parsed.type === 'arxiv';
  const endpoint = arxiv ? 'https://export.arxiv.org/api/query?id_list=' : 'https://api.crossref.org/works/';
  const source = arxiv ? 'arXiv' : 'Crossref';
  const timeout = AbortSignal.timeout(18000);
  const res = await fetch(endpoint + encodeURIComponent(parsed.id), {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    referrerPolicy: 'no-referrer',
  });
  if (!res.ok) throw new Error(`${source} 查询失败（HTTP ${res.status}），请核对编号或稍后再试`);
  const meta = arxiv ? parseArxivAtom(await res.text()) : parseCrossrefWork(await res.json());
  if (!meta) throw new Error(`${source} 未找到对应的论文，请核对编号`);
  if (arxiv) {
    if (meta.arxivId && !sameArxivId(meta.arxivId, parsed.id)) throw new Error('arXiv 返回的论文编号不匹配');
    if (parsed.version && meta.arxivId && meta.arxivId !== parsed.id) throw new Error('arXiv 返回的论文版本不匹配');
    meta.arxivId ||= parsed.id;
    meta.doi ||= parsed.doi || '';
    meta.url ||= 'https://arxiv.org/abs/' + meta.arxivId;
  } else {
    meta.doi ||= parsed.id;
    meta.url ||= 'https://doi.org/' + meta.doi;
  }
  return meta;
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

export function findExistingPaperByMeta(papers, { arxivId, doi }, excludeId) {
  const normDoi = normalizeDoi(doi);
  const normArxiv = normalizeArxivId(arxivId);
  return papers.find(p => !p.demo && p.id !== excludeId && (
    (normArxiv && sameArxivId(p.arxivId || p.url || p.doi, normArxiv))
    || (normDoi && normalizeDoi(p.doi || p.url) === normDoi)
  ));
}

export function paperSource(p) {
  const id = normalizeArxivId(p.arxivId) || normalizeArxivId(p.url);
  const pdfUrl = id && !p.hasPdf ? parseIdentifier(id).pdfUrl : '';
  const url = pdfUrl || safeURL(p.url) || parseIdentifier(id || p.doi)?.url;
  return url ? html`<a href="${url}" target="_blank" rel="noopener noreferrer">${pdfUrl ? '打开原 PDF' : '来源'} ↗</a>` : '';
}

async function readLocalPdfMeta(bytes, fileName, validateDownload = false) {
  const data = { fileName };
  let task;
  try {
    const pdfjs = await import('../../vendor/pdfjs/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc ||= new URL('../../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
    // PDF.js may transfer this buffer. The hash is already computed and the File stays intact.
    task = pdfjs.getDocument({ data: new Uint8Array(bytes) });
    const doc = await task.promise;
    if (validateDownload) {
      await doc.getPage(1);
      await doc.getPage(doc.numPages);
      return;
    }
    data.info = (await doc.getMetadata().catch(() => null))?.info;
    const page = await doc.getPage(1);
    data.pageHeight = page.getViewport({ scale: 1 }).height;
    data.firstPageItems = (await page.getTextContent()).items;
  } catch (err) {
    if (validateDownload) throw err;
    // Password-protected or malformed PDFs can still be stored with a filename fallback.
  } finally {
    if (task) await task.destroy().catch(() => {});
  }
  return extractLocalPdfMeta(data);
}

async function fetchArxivPdf(arxivId, signal) {
  try {
    const res = await fetch('/api/arxiv/pdf?id=' + encodeURIComponent(arxivId), {
      signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]),
    });
    if (!res.ok || Number(res.headers.get('content-length')) > MAX_SIZE) return null;
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength > MAX_SIZE || !isPdfBuffer(bytes)) return null;
    const name = arxivId.replace(/\//g, '_') + '.pdf';
    await readLocalPdfMeta(bytes.slice(0), name, true);
    return { file: new File([bytes], name, { type: 'application/pdf' }), hash: await sha256(bytes) };
  } catch {
    return null;
  }
}

function compatibleTitle(a, b, fileName = '') {
  const norm = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const stem = norm(fileName.replace(/\.pdf$/i, ''));
  return !a || !b || norm(a) === norm(b) || (norm(b) === stem && !!normalizeArxivId(fileName.replace(/\.pdf$/i, '')));
}

// Only update inferred fields if they haven't changed since the background request started.
function missingMeta(paper, meta, inferred = null) {
  const patch = {};
  for (const key of ['title', 'authors', 'year', 'venue', 'abstract', 'url', 'primaryCategory', 'workType']) {
    if (!meta[key] || (inferred && paper[key] !== inferred[key])) continue;
    if (key === 'venue' && meta[key] === 'arXiv' && paper.venue) continue;
    if (!paper[key] || inferred || (key === 'venue' && paper.venue === 'arXiv')) patch[key] = meta[key];
  }
  if (!paper.doi && meta.doi && !findExistingPaperByMeta(store.state.papers, { doi: meta.doi }, paper.id)) patch.doi = meta.doi;
  if (!paper.arxivId && meta.arxivId) patch.arxivId = meta.arxivId;
  if (inferred ? paper.category === inferred.category : paper.category === '未分类') {
    const category = suggestCategory({ ...paper, ...patch });
    if (category !== '未分类') patch.category = category;
  }
  return patch;
}

export async function updatePaper(paper, patch) {
  const before = { ...paper };
  Object.assign(paper, patch);
  const result = store.save();
  if (result.ok) {
    try { await result.durable; return true; } catch { return false; }
  }
  for (const key of Object.keys(patch)) {
    if (key in before) paper[key] = before[key];
    else delete paper[key];
  }
  return false;
}

async function enrichPaperSilently(paper, inferred) {
  const parsed = parseIdentifier(paper.arxivId || paper.doi);
  if (!parsed) return;
  const { arxivId, doi } = paper;
  try {
    const meta = await fetchMetadata(parsed).catch(err => {
      const fallback = parseIdentifier(doi);
      if (!arxivId || fallback?.type !== 'doi') throw err;
      return fetchMetadata(fallback);
    });
    const published = parseIdentifier(meta.doi || doi);
    if (arxivId && published?.type === 'doi' && meta.venue === 'arXiv') {
      const work = await fetchMetadata(published, AbortSignal.timeout(6000)).catch(() => null);
      if (work?.venue) {
        meta.venue = work.venue;
        meta.workType = work.workType;
        meta.year = work.year || meta.year;
      }
    }
    if (!store.state.papers.includes(paper) || paper.arxivId !== arxivId || paper.doi !== doi) return;
    if (!compatibleTitle(meta.title, paper.title, paper.fileName)) return;
    const patch = missingMeta(paper, meta, inferred);
    if (!Object.keys(patch).length || !await updatePaper(paper, patch)) return;
    if (store.state.current.paperId === paper.id && typeof document !== 'undefined') {
      const node = $('#rTitle')?.firstChild;
      if (node?.nodeType === 3) node.nodeValue = paper.title;
    }
    store.notify('metadata-enriched', paper.id);
  } catch {
    // Metadata is optional. Local import and reading work completely offline.
  }
}

// Create-only uploads may outlive a cancellation or an ambiguous response.
// Never remove a shared object on an unconfirmed state write.
async function saveImport(existing, meta, pdf, signal) {
  const { title, authors, year, venue, doi, arxivId, url, abstract, category, primaryCategory, workType } = meta;
  const paper = existing || newPaper({
    title, authors, year, venue, doi, arxivId: arxivId || '', url, abstract,
    category, primaryCategory, workType, readerView: 'text',
  });
  const patch = existing ? missingMeta(paper, meta) : {};
  if (pdf) {
    const { file, hash } = pdf;
    if (paper.hash && hash !== paper.hash) throw new Error('此记录已有其他版本，请导入原始 PDF 以保留标注位置');
    signal?.throwIfAborted();
    await dbPut(paper.id, file, true);
    Object.assign(patch, { hasPdf: true, hash, fileName: file.name, size: file.size, readerView: 'pdf' });
  }
  await store.commit(s => {
    const target = s.papers.find(p => p.id === paper.id);
    if (existing && !target) throw new Error('原论文已移除');
    if (target?.hasPdf && target.hash !== pdf?.hash) throw new Error('已有 PDF，请重新加载');
    if (!existing) s.papers.push({ ...paper, ...patch });
    else Object.assign(target, patch);
  }, signal);
  return store.state.papers.find(p => p.id === paper.id);
}

export async function importFiles(fileList, { open = true } = {}) {
  const imported = [];
  for (const file of Array.from(fileList || []).filter(Boolean)) {
    try {
      if (file.size > MAX_SIZE) throw new Error('超过 120 MB，未导入');
      if (!isPdfBuffer(await file.slice(0, 5).arrayBuffer())) throw new Error('不是有效的 PDF');
      const bytes = await file.arrayBuffer();
      const hash = await sha256(bytes);
      const exact = store.state.papers.find(p => p.hash === hash);
      if (exact?.hasPdf && await dbGet(exact.id)) {
        toast(`「${exact.title}」已在库中，未重复导入`);
        imported.push(exact);
        continue;
      }
      const meta = await readLocalPdfMeta(bytes, file.name);
      let existing = exact || findExistingPaperByMeta(store.state.papers, meta);
      if (existing && !exact && (existing.hasPdf || existing.hash || !compatibleTitle(existing.title, meta.title, file.name))) {
        toast('编号相同但文件或标题不同，已保留原记录并单独导入');
        existing = null;
      }
      const paper = await saveImport(existing, meta, { file, hash });
      imported.push(paper);
      toast(`${existing ? '已关联 PDF 到' : '已导入'}「${paper.title}」`, { type: 'ok' });
      if (!existing || !paper.authors || !paper.abstract || !paper.year || !paper.venue) {
        enrichPaperSilently(paper, existing ? null : { ...paper });
      }
    } catch (err) {
      toast(`${file.name}：${err.message || '浏览器文件存储不可用'}`, { type: 'error' });
    }
  }
  if (open && imported.length) {
    if ($('#modal[open] [data-import-result]')) closeModal();
    const hash = '#/read/' + imported[0].id;
    if (location.hash === hash && ($('#doc.text-mode') || $('#reimport')) && imported[0].hasPdf) window.dispatchEvent(new Event('hashchange'));
    else location.hash = hash;
  }
  return imported;
}

export function importByIdentifierModal(onDone = null) {
  let activeAbort = null;
  const dlg = modal({
    title: 'arXiv / DOI 一键导入',
    onClose: () => { if (activeAbort) activeAbort.abort(); },
    body: html`<form id="idImportForm">
      <div class="field">
        <label for="identifier">arXiv 链接 / 编号或 DOI</label>
        <input id="identifier" type="text" name="identifier" placeholder="例如 2412.01234v2、cs/0501001 或 10.1109/…" required autocomplete="off">
        <div class="hint">自动获取标题、作者、年份、出处、摘要并推荐学科分类。arXiv 论文会自动尝试下载 PDF。</div>
      </div>
      <div id="idImportStatus" role="status"></div>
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

  function showResult(paper, duplicate) {
    const hint = paper.arxivId ? '未下载到 PDF，可打开原 PDF 后下载。' : '可从来源页面下载 PDF。';
    render($('.modal-body', dlg), html`<div class="stack" data-import-result>
      <div class="${duplicate ? 'note-banner' : 'ok-banner'}">${duplicate ? '库中已有相同文献，未重复导入' : '已保存论文信息'} · <b>${paper.title}</b></div>
      <div class="small muted">${[paper.authors, paper.year, paper.venue, paper.category].filter(Boolean).join(' · ')}</div>
      ${paper.abstract ? html`<div class="small">${paper.abstract}</div>` : ''}
      ${paper.hasPdf ? '' : html`<div class="note-banner">${hint}将文件拖入窗口，识别到相同的 arXiv ID 或 DOI 后会自动关联。</div>`}
      <div class="row">${paperSource(paper)}</div>
      <div class="modal-actions">
        <button class="btn" data-finish>完成</button>
        <button class="btn btn-primary" data-read-now>打开该论文</button>
      </div>
    </div>`);
    $('[data-read-now]', dlg).onclick = () => { closeModal(); location.hash = '#/read/' + paper.id; };
    $('[data-finish]', dlg).onclick = closeModal;
  }

  form.onsubmit = async e => {
    e.preventDefault();
    if (submitBtn.disabled) return;
    const parsed = parseIdentifier(input.value);
    if (!parsed) {
      render(statusEl, html`<div class="danger-banner">请输入有效的 arXiv 编号、链接或 DOI。</div>`);
      input.focus();
      return;
    }
    const arxiv = parsed.type === 'arxiv';
    const ids = arxiv ? { arxivId: parsed.id, doi: parsed.doi } : { doi: parsed.id };
    let existing = findExistingPaperByMeta(store.state.papers, ids);
    if (existing && (!arxiv || (existing.hasPdf && await dbGet(existing.id).catch(() => true)))) return showResult(existing, true);
    if (!dlg.open || !form.isConnected) return;
    const ctrl = new AbortController();
    activeAbort = ctrl;
    submitBtn.disabled = input.disabled = true;
    submitBtn.textContent = '正在导入…';
    statusEl.textContent = `正在从 ${arxiv ? 'arXiv' : 'Crossref'} 获取论文信息…`;

    try {
      // A saved arXiv record can retry just the PDF after a static deployment switches to a proxy.
      const meta = existing || await fetchMetadata(parsed, ctrl.signal);
      if (!dlg.open || !form.isConnected) return;
      existing ||= findExistingPaperByMeta(store.state.papers, meta);
      let pdf = null;
      const arxivId = normalizeArxivId(meta.arxivId || ids.arxivId);
      if (arxivId && (!existing?.hasPdf || !await dbGet(existing.id))) {
        statusEl.textContent = `正在下载「${meta.title}」的 arXiv PDF…`;
        pdf = await fetchArxivPdf(arxivId, ctrl.signal);
      }
      if (!dlg.open || !form.isConnected) return;
      const sameFile = pdf && store.state.papers.find(p => p.hash === pdf.hash);
      existing ||= sameFile || findExistingPaperByMeta(store.state.papers, meta);
      if (sameFile && existing !== sameFile) return showResult(sameFile, true);
      if (existing?.hasPdf && !pdf) throw new Error('PDF 文件缺失，下载失败，请重试或导入原文件');
      const paper = await saveImport(existing, meta, pdf, ctrl.signal);
      onDone?.(paper);
      if (pdf) {
        closeModal();
        toast(`已${existing ? '关联' : '下载'} PDF「${paper.title}」`, { type: 'ok' });
        location.hash = '#/read/' + paper.id;
      } else showResult(paper, !!existing);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      const msg = err.name === 'TimeoutError' ? '请求超时，请稍后重试' :
        err instanceof TypeError ? '无法连接文献服务，请检查网络或稍后重试' : err.message;
      render(statusEl, html`<div class="danger-banner">${msg}</div>`);
    } finally {
      activeAbort = null;
      submitBtn.disabled = input.disabled = false;
      submitBtn.textContent = '获取并导入';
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
