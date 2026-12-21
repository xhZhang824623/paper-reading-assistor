// Pure paper metadata utilities: arXiv / DOI parsing, Atom & Crossref parsing,
// local PDF first-page heuristic extraction, category suggestion, and BibTeX generation.
// No DOM dependencies so all logic runs identically in browser and node:test.

const OLD_ARXIV_ARCHIVES = new Set([
  'acc-phys', 'adap-org', 'alg-geom', 'ao-sci', 'astro-ph', 'atom-ph', 'bayes-an',
  'chao-dyn', 'chem-ph', 'cmp-lg', 'comp-gas', 'cond-mat', 'cs', 'dg-ga', 'econ',
  'eess', 'funct-an', 'gr-qc', 'hep-ex', 'hep-lat', 'hep-ph', 'hep-th', 'math',
  'math-ph', 'mtrl-th', 'nlin', 'nucl-ex', 'nucl-th', 'patt-sol', 'physics',
  'plasm-ph', 'q-alg', 'q-bio', 'q-fin', 'quant-ph', 'solv-int', 'stat', 'supr-con',
]);

const CITEKEY_STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'for', 'in', 'on', 'to', 'with', 'by', 'from', 'at',
  'as', 'and', 'or', 'via', 'towards', 'toward', 'using', 'based', 'into', 'over',
  'under', 'between', 'through', 'is', 'are', 'beyond', 'without', 'within',
]);

export function collapseSpaces(str) {
  return String(str ?? '').replace(/\s+/g, ' ').trim();
}

export function decodeXmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function stripMarkup(str) {
  if (!str) return '';
  let s = String(str);
  // Remove leading <jats:title>Abstract</jats:title> or <title>Abstract</title> in Crossref XML.
  s = s.replace(/^\s*<(?:[\w-]+:)?title[^>]*>\s*abstract\s*:?\s*<\/(?:[\w-]+:)?title>\s*/i, '');
  s = s.replace(/<\/(?:[\w-]+:)?(?:p|sec|div|li|br)\s*>/gi, ' ');
  s = s.replace(/<(?:[\w-]+:)?br\s*\/?>/gi, ' ').replace(/<\/?[a-z][^>]*>/gi, '');
  s = decodeXmlEntities(s);
  s = s.replace(/^abstract\s*[:.—\-]\s*/i, '');
  return collapseSpaces(s);
}

function stripTrailingPunct(raw) {
  let s = String(raw || '').trim();
  while (s.length > 0) {
    const last = s[s.length - 1];
    if ('.;,'.includes(last)) { s = s.slice(0, -1); continue; }
    if (last === ')' && (s.match(/\(/g) || []).length < (s.match(/\)/g) || []).length) { s = s.slice(0, -1); continue; }
    if (last === ']' && (s.match(/\[/g) || []).length < (s.match(/\]/g) || []).length) { s = s.slice(0, -1); continue; }
    if (last === '>' && (s.match(/</g) || []).length < (s.match(/>/g) || []).length) { s = s.slice(0, -1); continue; }
    break;
  }
  return s;
}

function makeArxivResult(rawId, extraDoi = '') {
  const cleaned = String(rawId || '').trim().replace(/\.pdf$/i, '').toLowerCase();
  const version = cleaned.match(/v[1-9]\d*$/)?.[0] || '';
  let baseId = cleaned.slice(0, cleaned.length - version.length);
  if (!/^\d{2}(?:0[1-9]|1[012])\.\d{4,5}$/.test(baseId)) {
    // An old-style subject suffix (cs.CV/...) is not part of the archive identifier.
    const old = /^([a-z-]+)(?:\.[a-z-]+)?\/(\d{2}(?:0[1-9]|1[012])\d{3})$/.exec(baseId);
    if (!old || !OLD_ARXIV_ARCHIVES.has(old[1])) return null;
    baseId = old[1] + '/' + old[2];
  }
  const id = baseId + version;
  return {
    type: 'arxiv', id, baseId, version, ...(extraDoi ? { doi: extraDoi } : {}),
    url: 'https://arxiv.org/abs/' + id, pdfUrl: 'https://arxiv.org/pdf/' + id + '.pdf',
  };
}

export function normalizeDoi(input) {
  if (!input) return '';
  let s = String(input).trim().replace(/^[<"']+|[>"']+$/g, '').trim();
  if (/^https?:\/\//i.test(s)) s = s.replace(/[?#].*$/, '');
  try { s = decodeURIComponent(s); } catch {}
  s = stripTrailingPunct(s.replace(/^(?:https?:\/\/(?:www\.|dx\.)?doi\.org\/|doi\s*:\s*)/i, '').trim());
  return /^10\.\d{4,9}\/[^\s"\\{}]+$/i.test(s) ? s.toLowerCase() : '';
}

export function safeURL(url) {
  try {
    const u = new URL(url);
    return ['http:', 'https:'].includes(u.protocol) ? u.href : '';
  } catch { return ''; }
}

export function normalizeArxivId(input) {
  const parsed = parseIdentifier(input);
  return parsed && parsed.type === 'arxiv' ? parsed.id : '';
}

export function arxivBaseId(id) {
  const norm = normalizeArxivId(id);
  if (!norm) return '';
  return norm.replace(/v\d+$/i, '').toLowerCase();
}

export function sameArxivId(a, b) {
  const ba = arxivBaseId(a);
  const bb = arxivBaseId(b);
  return Boolean(ba && bb && ba === bb);
}

/**
 * Recognize arXiv URLs / prefixed IDs / bare IDs (new & legacy) and DOI URLs / bare DOIs.
 * Returns { type: 'arxiv', id, baseId, version, url, pdfUrl }
 *      or { type: 'doi', id, url }
 *      or null if unrecognized.
 */
export function parseIdentifier(input) {
  if (input == null) return null;
  let s = String(input).trim().replace(/^[<"'`(\[]+|[>"'`]+$/g, '').trim();
  if (!s) return null;

  // Strip trailing subject tag like "arXiv:2412.01234v2 [cs.RO]"
  s = s.replace(/\s+\[[A-Za-z]{2,}(?:-[A-Za-z]+)?(?:\.[A-Za-z-]+)?\]\s*$/, '').trim();
  s = stripTrailingPunct(s);

  const isUrl = /^https?:\/\//i.test(s);
  if (isUrl) s = s.replace(/[?#].*$/, '');
  try { s = decodeURIComponent(s); } catch {}
  const arxivUrl = /^https?:\/\/(?:[\w-]+\.)?(?:arxiv|ar5iv)\.org\/(?:abs|pdf|html|e-print|format)\/(.+?)\/*$/i.exec(s);
  if (arxivUrl) return makeArxivResult(arxivUrl[1]);
  const doi = normalizeDoi(isUrl ? s.match(/\/(10\.\d{4,9}\/.+)$/i)?.[1] : s);
  if (doi) {
    const preprint = /^10\.48550\/arxiv\.(.+)$/i.exec(doi);
    return (preprint && makeArxivResult(preprint[1], doi))
      || { type: 'doi', id: doi, url: 'https://doi.org/' + doi };
  }
  return makeArxivResult(s.replace(/^arxiv\s*[:/]\s*(?:abs\/|pdf\/)?/i, ''));
}

function upgradeArxivUrl(url) {
  if (!url) return '';
  return safeURL(url).replace(/^http:\/\/((?:export\.)?arxiv\.org\/)/i, 'https://$1');
}

function extractTag(xml, tagName) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = re.exec(xml);
  return m ? m[1] : '';
}

/**
 * Parse arXiv Atom XML response without DOMParser.
 * Returns normalized metadata object or null if no valid <entry> exists.
 */
export function parseArxivAtom(xmlText) {
  if (!xmlText || typeof xmlText !== 'string') return null;
  xmlText = xmlText.replace(/<(\/?)atom:/gi, '<$1');
  const entryMatch = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/i.exec(xmlText);
  if (!entryMatch) return null;
  const entry = entryMatch[1];

  const rawId = collapseSpaces(decodeXmlEntities(extractTag(entry, 'id')));
  if (/arxiv\.org\/api\/errors/i.test(rawId)) return null;

  const title = collapseSpaces(decodeXmlEntities(extractTag(entry, 'title')));
  const authorList = [];
  const authorRe = /<author(?:\s[^>]*)?>([\s\S]*?)<\/author>/gi;
  let am;
  while ((am = authorRe.exec(entry)) !== null) {
    const name = collapseSpaces(decodeXmlEntities(extractTag(am[1], 'name')));
    if (name) authorList.push(name);
  }
  if (!title || (title === 'Error' && !authorList.length)) return null;

  const published = collapseSpaces(extractTag(entry, 'published')) || collapseSpaces(extractTag(entry, 'updated'));
  const yearMatch = /^(\d{4})/.exec(published);
  const year = yearMatch ? yearMatch[1] : '';

  const abstract = collapseSpaces(decodeXmlEntities(extractTag(entry, 'summary')));
  const rawDoi = collapseSpaces(decodeXmlEntities(extractTag(entry, 'arxiv:doi')));
  let doi = normalizeDoi(rawDoi);
  const journalRef = collapseSpaces(decodeXmlEntities(extractTag(entry, 'arxiv:journal_ref')));
  const comment = collapseSpaces(decodeXmlEntities(extractTag(entry, 'arxiv:comment')));

  const primMatch = /<arxiv:primary_category\b[^>]*?\bterm=["']([^"']+)["']/i.exec(entry);
  const categories = [];
  const catRe = /<category\b[^>]*?\bterm=["']([^"']+)["']/gi;
  let cm;
  while ((cm = catRe.exec(entry)) !== null) {
    if (cm[1] && !categories.includes(cm[1])) categories.push(cm[1]);
  }
  const primaryCategory = primMatch ? primMatch[1] : (categories[0] || '');

  let pdfUrl = '';
  let altUrl = '';
  const linkRe = /<link\b([^>]*?)\/?>/gi;
  let lm;
  while ((lm = linkRe.exec(entry)) !== null) {
    const attrs = lm[1];
    const hrefMatch = /\bhref=["']([^"']+)["']/i.exec(attrs);
    if (!hrefMatch) continue;
    const href = decodeXmlEntities(hrefMatch[1]);
    const titleAttr = (/\btitle=["']([^"']+)["']/i.exec(attrs) || [])[1] || '';
    const typeAttr = (/\btype=["']([^"']+)["']/i.exec(attrs) || [])[1] || '';
    const relAttr = (/\brel=["']([^"']+)["']/i.exec(attrs) || [])[1] || '';
    if (titleAttr.toLowerCase() === 'pdf' || typeAttr.toLowerCase() === 'application/pdf') {
      pdfUrl = upgradeArxivUrl(href);
    } else if (titleAttr.toLowerCase() === 'doi' && !doi) {
      doi = normalizeDoi(href);
    } else if (relAttr.toLowerCase() === 'alternate') {
      altUrl = upgradeArxivUrl(href);
    }
  }

  const parsedId = parseIdentifier(rawId) || parseIdentifier(altUrl) || parseIdentifier(pdfUrl);
  const arxivId = parsedId && parsedId.type === 'arxiv' ? parsedId.id : '';
  const url = altUrl || (arxivId ? `https://arxiv.org/abs/${arxivId}` : upgradeArxivUrl(rawId));
  if (!pdfUrl && arxivId) pdfUrl = `https://arxiv.org/pdf/${arxivId}.pdf`;

  const venue = journalRef || 'arXiv';
  const category = suggestCategory({ title, abstract, venue: journalRef || comment, primaryCategory });

  return {
    arxivId,
    title,
    authors: authorList.join(', '),
    authorList,
    year,
    abstract,
    doi,
    journalRef,
    comment,
    venue,
    primaryCategory,
    categories,
    url,
    pdfUrl,
    category,
  };
}

function extractCrossrefYear(msg) {
  const fields = ['published', 'published-print', 'published-online', 'issued', 'created'];
  for (const key of fields) {
    const parts = msg[key] && msg[key]['date-parts'];
    const yr = Array.isArray(parts) && Array.isArray(parts[0]) ? parts[0][0] : null;
    if (Number.isInteger(yr) && yr >= 1800 && yr <= 2100) return String(yr);
    if (typeof yr === 'string' && /^\d{4}$/.test(yr)) return yr;
  }
  return '';
}

/**
 * Parse Crossref /works/<doi> response JSON (accepts either top-level { message } or message directly).
 */
export function parseCrossrefWork(jsonObj) {
  if (!jsonObj || typeof jsonObj !== 'object') return null;
  const msg = jsonObj.message && typeof jsonObj.message === 'object' ? jsonObj.message : jsonObj;
  if (!msg || typeof msg !== 'object') return null;

  const rawTitle = Array.isArray(msg.title) ? msg.title[0] : (typeof msg.title === 'string' ? msg.title : '');
  const rawSub = Array.isArray(msg.subtitle) ? msg.subtitle[0] : (typeof msg.subtitle === 'string' ? msg.subtitle : '');
  let title = stripMarkup(rawTitle);
  const subtitle = stripMarkup(rawSub);
  if (title && subtitle && !title.toLowerCase().includes(subtitle.toLowerCase())) {
    title = `${title}: ${subtitle}`;
  }

  const authorList = [];
  for (const a of Array.isArray(msg.author) ? msg.author : []) {
    if (!a || typeof a !== 'object') continue;
    const given = collapseSpaces(a.given || '');
    const family = collapseSpaces(a.family || '');
    const name = given && family ? `${given} ${family}` : (family || given || collapseSpaces(a.name || ''));
    if (name) authorList.push(name);
  }

  const year = extractCrossrefYear(msg);
  const rawContainer = Array.isArray(msg['container-title']) ? msg['container-title'][0]
    : (typeof msg['container-title'] === 'string' ? msg['container-title'] : '');
  const rawShort = Array.isArray(msg['short-container-title']) ? msg['short-container-title'][0] : '';
  const eventName = msg.event && typeof msg.event === 'object' ? (msg.event.name || '') : '';
  const venue = stripMarkup(rawContainer || rawShort || eventName);

  const doi = normalizeDoi(msg.DOI || '');
  if (!title) return null;

  let url = safeURL(msg.URL || '');
  if (doi && (!url || /^https?:\/\/(?:dx\.)?doi\.org\//i.test(url))) {
    url = `https://doi.org/${doi}`;
  }
  const abstract = stripMarkup(msg.abstract || '');
  const category = suggestCategory({ title, abstract, venue });

  return {
    title,
    authors: authorList.join(', '),
    authorList,
    year,
    venue,
    doi,
    url,
    abstract,
    workType: msg.type || '',
    category,
  };
}

const SURGICAL_RULES = [
  [/\b(?:surgical\s+robot\w*|robot(?:ic)?[-\s]+assisted\s+surg\w*|robotic\s+surg\w*|autonomous\s+surg\w*)\b/i, 5],
  [/\b(?:da\s*vinci|dvrk|raven[-\s]?ii|sentire|versius|hugo\s+ras)\b/i, 5],
  [/\b(?:teleoperat\w+|laparoscop\w+|endoscop\w+|minimally\s+invasive\s+surg\w*|microsurg\w*)\b/i, 4],
  [/\b(?:surgical\s+(?:tool|instrument|workflow|phase|scene|skill|gesture|navigation|suturing|manipulation))\b/i, 4],
  [/\b(?:continuum\s+robot\w*|steerable\s+needle\w*|catheter\s+robot\w*|tendon[-\s]driven)\b/i, 4],
  [/\b(?:haptic\w*|force\s+feedback|kinematics|inverse\s+kinematics|suturing|trocar|end[-\s]effector)\b/i, 3],
  [/\bsurg(?:ical|ery|eon|eries)\b/i, 3],
  [/\brobot(?:ic|ics|s)?\b/i, 2.5],
];

const MEDICAL_RULES = [
  [/\bMICCAI\b/i, 3],
  [/\b(?:medical\s+imag\w*|biomedical\s+imag\w*|clinical\s+imag\w*|radiolog\w*|histopatholog\w*|whole[-\s]slide\s+imag\w*)\b/i, 5],
  [/\b(?:computed\s+tomography|magnetic\s+resonance|ultrasound|ultrasonograph\w*|echocardiograph\w*|mammograph\w*|fluoroscop\w*|angiograph\w*|optical\s+coherence\s+tomography)\b/i, 4.5],
  [/\b(?:MRI|fMRI|PET[-\/]CT|DICOM|NIfTI|nnU-?Net)\b/i, 4],
  [/\bCT\b/i, 3.5],
  [/\b(?:ct\s+(?:scan\w*|imag\w*|volum\w*|angiograph\w*|segment\w*))\b/i, 4],
  [/\b(?:patholog\w*|anatom(?:y|ical)|lesion\w*|tumou?r\w*|organ\s+segmentation|chest\s+x-?ray|x-?ray|fundus|dermoscopy)\b/i, 3.5],
  [/\b(?:u-net|clinical|patient(?:s)?|diagnos(?:is|tic)|liver|cardiac|brain\s+mri|prostate|lung\s+nodule)\b/i, 2],
  [/\bsegmentation\b/i, 2],
];

const VISION_RULES = [
  [/\b(?:cs\.CV|CVPR|ICCV|ECCV)\b/i, 3],
  [/\b(?:computer\s+vision|3dgs|3d\s+gaussian\s+splatting|gaussian\s+splatting|nerf|neural\s+radiance\s+field\w*)\b/i, 4.5],
  [/\b(?:object\s+detection|diffusion\s+model\w*|stable\s+diffusion|vision\s+transformer\w*|optical\s+flow|visual\s+slam|structure\s+from\s+motion)\b/i, 4],
  [/\b(?:pose\s+estimation|depth\s+estimation|point\s+cloud\w*|3d\s+reconstruction|scene\s+reconstruction|super[-\s]resolution|image\s+restoration|image\s+generation|video\s+generation|vision[-\s]language)\b/i, 3.5],
  [/\b(?:semantic\s+segmentation|instance\s+segmentation|panoptic\s+segmentation|object\s+tracking|visual\s+tracking|feature\s+matching|multi[-\s]view\s+stereo)\b/i, 3.5],
  [/\b(?:vision|visual|detection|diffusion|rendering)\b/i, 2],
];

function scoreRules(text, rules, weight = 1) {
  if (!text) return 0;
  let total = 0;
  for (const [re, pts] of rules) {
    if (re.test(text)) total += pts * weight;
  }
  return total;
}

/**
 * Suggest one of ['手术机器人', '医学影像', '计算机视觉', '未分类'].
 */
export function suggestCategory({ title = '', abstract = '', venue = '', primaryCategory = '' } = {}) {
  const scores = { '手术机器人': 0, '医学影像': 0, '计算机视觉': 0 };
  const t = String(title || '');
  const a = String(abstract || '');
  const v = String(venue || '');
  const pc = String(primaryCategory || '').trim();

  scores['手术机器人'] += scoreRules(t, SURGICAL_RULES, 2.0) + scoreRules(a, SURGICAL_RULES, 1.0) + scoreRules(v, SURGICAL_RULES, 1.4);
  scores['医学影像'] += scoreRules(t, MEDICAL_RULES, 2.0) + scoreRules(a, MEDICAL_RULES, 1.0) + scoreRules(v, MEDICAL_RULES, 1.4);
  scores['计算机视觉'] += scoreRules(t, VISION_RULES, 2.0) + scoreRules(a, VISION_RULES, 1.0) + scoreRules(v, VISION_RULES, 1.4);

  if (/手术|机器人|腹腔镜|内窥镜|内镜|力反馈/.test(t + ' ' + a)) scores['手术机器人'] += 7;
  if (/医学影像|医学图像|超声|磁共振|病理|解剖|分割/.test(t + ' ' + a)) scores['医学影像'] += 6;
  if (/视觉|目标检测|扩散模型/.test(t + ' ' + a)) scores['计算机视觉'] += 4;

  // Venue signals
  if (/\b(?:ICRA|IROS|RA-L|RAL|T-RO|TRO|ISMR|IPCAI|Hamlyn|IJRR|Science\s+Robotics)\b/i.test(v)) {
    scores['手术机器人'] += 5;
  }
  if (/\bMedIA\b/.test(v) || /\b(?:TMI|IEEE\s+Transactions\s+on\s+Medical\s+Imaging|Medical\s+Image\s+Analysis|ISBI|IPMI|MIDL|Radiology)\b/i.test(v)) {
    scores['医学影像'] += 5.5;
  }
  if (/\b(?:TPAMI|PAMI|IJCV|BMVC|WACV|SIGGRAPH|3DV)\b/i.test(v)) {
    scores['计算机视觉'] += 5;
  }

  // arXiv primary category signals (kept balanced so surgical/medical papers in cs.CV still classify by domain)
  if (/^cs\.RO$/i.test(pc)) scores['手术机器人'] += 4.5;
  if (/^(?:eess\.IV|q-bio\.QM|physics\.med-ph)$/i.test(pc)) scores['医学影像'] += 4.5;
  if (/^(?:cs\.CV|cs\.GR)$/i.test(pc)) scores['计算机视觉'] += 3.5;

  // Priority tie-break order: domain-specific categories first
  const order = ['手术机器人', '医学影像', '计算机视觉'];
  let best = '未分类';
  let bestScore = 0;
  for (const cat of order) {
    if (scores[cat] > bestScore) {
      bestScore = scores[cat];
      best = cat;
    }
  }
  return bestScore >= 2 ? best : '未分类';
}

export function cleanFileTitle(fileName) {
  const base = String(fileName || 'paper')
    .replace(/^.*[\\/]/, '')
    .replace(/\.pdf$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return base || '未命名论文';
}

const BOGUS_TITLE_RE = /^(?:untitled(?:\s*\d*)?|无标题|未命名|microsoft\s+(?:word|powerpoint|office)\b.*|word\s*-\s*.*|powerpoint\s+presentation|latex\b.*|pdftex\b.*|xelatex\b.*|lualatex\b.*|overleaf\b.*|tex\s+output.*|dvips\b.*|ghostscript\b.*|bare_(?:jrnl|conf|adv)\b.*|conference_template.*|template.*|camera[-_\s]?ready.*|manuscript|main|paper|root|document\d*|sample|article|elsarticle.*|springer.*|arxiv\s*:?\s*\d{4}\.\d{4,5}(?:v\d+)?|\d{4}\.\d{4,5}(?:v\d+)?|10\.\d{4,9}\/\S+)$/i;

function isValidInfoTitle(raw, fileName = '') {
  const t = collapseSpaces(raw);
  if (!t || t.length < 4 || t.length > 320) return false;
  if (BOGUS_TITLE_RE.test(t)) return false;
  if (/\.(?:doc|docx|tex|dvi|ps|pdf|indd|pptx|odt)$/i.test(t)) return false;
  if (/^[A-Za-z]:\\|^\/(?:Users|home|tmp|var)\//.test(t)) return false;
  if (!/[A-Za-z\u4e00-\u9fa5]/.test(t)) return false;
  // Single token with underscores/hyphens and no spaces is usually a slug/filename
  if (!/\s/.test(t) && /[_/]/.test(t)) return false;
  const stem = String(fileName || '').replace(/^.*[\\/]/, '').replace(/\.pdf$/i, '');
  if (stem && t === stem && /^\d{4}\.\d{4,5}/.test(t)) return false;
  return true;
}

const BOGUS_AUTHOR_RE = /^(?:unknown|author|authors|anonymous|anonymous\s+authors?|user|admin|administrator|owner|microsoft|office|latex|pdftex|overleaf|ieee|springer|elsevier|acm|default|none|null|untitled)$/i;

function cleanInfoAuthor(raw) {
  const s = collapseSpaces(raw);
  if (!s || s.length < 2 || s.length > 400) return '';
  if (BOGUS_AUTHOR_RE.test(s)) return '';
  if (!/[A-Za-z\u4e00-\u9fa5]/.test(s)) return '';
  // Ignore single lowercase OS login like "ubuntu" or "zhang123"
  if (!/\s/.test(s) && /^[a-z0-9_-]+$/.test(s)) return '';
  const parts = s.split(/\s*(?:;|，|,|\band\b|&)\s*/i).map(x => collapseSpaces(x)).filter(Boolean);
  return parts.join(', ');
}

const HEADER_BOILERPLATE_RE = /^(?:arxiv\s*:|https?:\/\/|10\.\d{4,9}\/|preprint\b|under\s+review\b|published\s+(?:as|in)\b|accepted\s+(?:to|at|by|for)\b|submitted\s+to\b|to\s+appear\s+in\b|copyright\b|©|\(c\)|all\s+rights\s+reserved|authorized\s+licensed\s+use|downloaded\s+on|digital\s+object\s+identifier|\bdoi\s*:|issn\s*[\d-]|isbn\s*[\d-]|vol(?:ume)?\.?\s*\d|no\.?\s*\d|pp\.?\s*\d|page\s+\d|\d+\s*$|ieee\s+transactions\s+on\b|journal\s+of\b|proceedings\s+of\b|lecture\s+notes\s+in\b|\d{4}\s+ieee(?:\/cvf)?\b|cvpr\s+\d{4}$|iccv\s+\d{4}$|eccv\s+\d{4}$|miccai\s+\d{4}$|neurips\s+\d{4}$|iclr\s+\d{4}$|icml\s+\d{4}$)/i;

const SECTION_STOP_RE = /^(?:abstract|a\s*b\s*s\s*t\s*r\s*a\s*c\s*t|摘\s*要)(?:$|[\s:.—\-])|^(?:1\.?|I\.?)\s+(?:introduction|引言)\b|^(?:keywords|index\s+terms)\s*[:.—\-]/i;

const AFFILIATION_LINE_RE = /@|\b(?:university|universit[äa]t|universit[éè]|institute|institution|department|dept\.|school\s+of|college\s+of|laboratory|laboratories|faculty\s+of|hospital|medical\s+center|medical\s+centre|academy\s+of\s+sciences|research\s+center|research\s+centre|google|microsoft|meta\s+ai|deepmind|nvidia|corp\.|corporation|inc\.|ltd\.|gmbh|corresponding\s+author|equal\s+contribution|work\s+done\s+(?:at|during|while)|http:\/\/|https:\/\/|www\.|github\.com)\b/i;

function groupFirstPageLines(items, pageHeight = 0) {
  if (!Array.isArray(items) || !items.length) return { lines: [], fullText: '', estimatedPageHeight: 792 };
  let maxTy = 0;
  for (const it of items) {
    if (it && Array.isArray(it.transform) && typeof it.transform[5] === 'number') {
      if (it.transform[5] > maxTy) maxTy = it.transform[5];
    }
  }
  const effPageH = pageHeight > 0 ? pageHeight : (maxTy > 0 ? Math.max(792, maxTy + 48) : 792);

  // Simplified text sources can omit coordinates. Keep their supplied order.
  let nextTop = 0;
  const rawTokens = [];
  const normItems = [];

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it || typeof it.str !== 'string') continue;
    rawTokens.push(it.str + (it.hasEOL ? '\n' : ' '));
    const str = it.str;
    if (!str.trim() && !it.hasEOL) continue;

    let topY, x, h, w, rotated = false;
    if (Array.isArray(it.transform) && it.transform.length >= 6 && typeof it.top !== 'number' && typeof it.y !== 'number') {
      const t = it.transform;
      rotated = Math.abs(t[0]) < 1e-3 && Math.abs(t[1]) > 1e-3;
      h = Math.abs(it.height || Math.hypot(t[2], t[3]) || Math.hypot(t[0], t[1])) || 10;
      x = typeof t[4] === 'number' ? t[4] : 0;
      topY = effPageH - (typeof t[5] === 'number' ? t[5] : 0);
      w = typeof it.width === 'number' ? it.width : 0;
    } else {
      h = Math.abs(it.height || it.fontSize || it.h) || 10;
      x = typeof it.x === 'number' ? it.x : 0;
      topY = typeof it.top === 'number' ? it.top : (typeof it.y === 'number' ? it.y : nextTop);
      nextTop = topY + h * 1.35;
      w = typeof it.width === 'number' ? it.width : (typeof it.w === 'number' ? it.w : 0);
    }
    if (rotated) continue;
    normItems.push({ str, x, topY, h, w, hasEOL: !!it.hasEOL, idx: i });
  }

  // Group into horizontal lines by topY proximity
  const sorted = normItems.slice().sort((a, b) => (Math.abs(a.topY - b.topY) <= Math.min(a.h, b.h) * 0.5 ? a.x - b.x : a.topY - b.topY));
  const buckets = [];
  for (const it of sorted) {
    if (!it.str.trim()) continue;
    let bucket = null;
    for (let k = buckets.length - 1; k >= Math.max(0, buckets.length - 4); k--) {
      const b = buckets[k];
      if (Math.abs(it.topY - b.topY) <= Math.max(b.h, it.h) * 0.55) {
        bucket = b;
        break;
      }
    }
    if (!bucket) {
      bucket = { topY: it.topY, h: it.h, parts: [it] };
      buckets.push(bucket);
    } else {
      bucket.parts.push(it);
      // Weight font height towards longer text runs so tiny superscripts don't distort line height
      if (it.str.trim().length >= 2 && it.h > bucket.h) bucket.h = it.h;
    }
  }

  buckets.sort((a, b) => a.topY - b.topY);
  const lines = [];
  for (const b of buckets) {
    b.parts.sort((p, q) => p.x - q.x || p.idx - q.idx);
    let rawLine = '';
    let prev = null;
    for (const part of b.parts) {
      if (!prev) {
        rawLine = part.str;
      } else {
        const gap = prev.w > 0 ? part.x - (prev.x + prev.w) : null;
        if (/\s$/.test(rawLine) || /^\s/.test(part.str)) {
          rawLine += part.str;
        } else if (gap !== null) {
          // Large horizontal gap (e.g. multi-column author blocks on the same row) -> double space so author splitter sees boundary
          if (gap > b.h * 1.8) rawLine += '  ' + part.str;
          else if (gap > b.h * 0.08) rawLine += ' ' + part.str;
          else rawLine += part.str;
        } else {
          rawLine += ' ' + part.str;
        }
      }
      prev = part;
    }
    const text = collapseSpaces(rawLine);
    if (!text) continue;
    lines.push({
      text,
      rawText: rawLine.trim(),
      topY: b.topY,
      h: b.h,
      x: b.parts[0].x,
    });
  }

  const fullText = rawTokens.join('').replace(/[ \t]+/g, ' ').trim();
  const maxLineY = lines.length ? Math.max(effPageH, lines[lines.length - 1].topY + 40) : effPageH;
  return { lines, fullText, estimatedPageHeight: maxLineY };
}

function median(nums) {
  if (!nums.length) return 10;
  const s = nums.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function joinTitleLines(titleLines) {
  let out = '';
  for (const l of titleLines) {
    const t = l.text.trim();
    if (!out) { out = t; continue; }
    if (/[A-Za-z]-$/.test(out) && /^[a-z]/.test(t)) {
      out = out.slice(0, -1) + t;
    } else {
      out += ' ' + t;
    }
  }
  return collapseSpaces(out);
}

function parseAuthorLines(lines) {
  const names = [];
  for (const line of lines) {
    let raw = (line.rawText || line.text).normalize('NFKC');
    // Remove IEEE membership suffixes before splitting on commas
    raw = raw.replace(/,?\s*\b(?:Life\s+|Senior\s+|Graduate\s+Student\s+|Student\s+)?(?:Member|Fellow),?\s*IEEE\b/gi, '');
    // Remove parenthetical ORCIDs or footnotes
    raw = raw.replace(/\([^)]*(?:orcid|http|@|equal|corresponding)[^)]*\)/gi, '');
    // Remove superscript affiliation digits/markers attached to words: "Zhang1,2*" -> "Zhang", "Li1,†" -> "Li"
    raw = raw.replace(/[\d*†‡§¶∗]+(?:[,，]\s*[\d*†‡§¶∗]+)*/g, ' ');

    const chunks = raw.split(/\s{2,}|\s*(?:;|，|,|\band\b|&|·|•)\s*/i);
    for (const chunk of chunks) {
      const cleaned = collapseSpaces(chunk).replace(/^[-–—:]+|[-–—:]+$/g, '').trim();
      if (!cleaned || cleaned.length < 2 || cleaned.length > 48) continue;
      if (!/[A-Za-z\u00C0-\u024F\u4e00-\u9fa5]/.test(cleaned)) continue;
      if (AFFILIATION_LINE_RE.test(cleaned) || HEADER_BOILERPLATE_RE.test(cleaned) || SECTION_STOP_RE.test(cleaned)) continue;
      if (/^(?:by|authors?)$/i.test(cleaned)) continue;
      // Western names usually have at least 2 tokens (First Last or F. Last), CJK names 2-4 chars
      const isCjk = /^[\u4e00-\u9fa5]{2,5}$/.test(cleaned);
      const words = cleaned.split(/\s+/);
      if (!isCjk && (words.length < 2 || words.length > 6)) continue;
      if (!isCjk && words.some(w => w.length > 24)) continue;
      if (!names.includes(cleaned)) names.push(cleaned);
    }
  }
  return names.join(', ');
}

function detectVenueFromPage(lines) {
  const venuePatterns = [
    [/\b(CVPR|ICCV|ECCV|MICCAI|ICRA|IROS|NeurIPS|NIPS|ICML|ICLR|AAAI|IJCAI|SIGGRAPH|ISMR|IPCAI|ISBI|IPMI|MIDL|BMVC|WACV)\b/i, m => m[1].toUpperCase() === 'NEURIPS' ? 'NeurIPS' : m[1].toUpperCase()],
    [/\b(IEEE\s+Transactions\s+on\s+Medical\s+Imaging)\b/i, () => 'IEEE Transactions on Medical Imaging'],
    [/\b(IEEE\s+Transactions\s+on\s+Robotics)\b/i, () => 'IEEE Transactions on Robotics'],
    [/\b(IEEE\s+Robotics\s+and\s+Automation\s+Letters)\b/i, () => 'IEEE Robotics and Automation Letters'],
    [/\b(IEEE\s+Transactions\s+on\s+Pattern\s+Analysis\s+and\s+Machine\s+Intelligence)\b/i, () => 'IEEE TPAMI'],
    [/\b(Medical\s+Image\s+Analysis)\b/i, () => 'Medical Image Analysis'],
    [/\b(Science\s+Robotics)\b/i, () => 'Science Robotics'],
    [/\b(Nature\s+Medicine|Nature\s+Biomedical\s+Engineering|Nature\s+Methods|Nature\s+Communications)\b/i, m => collapseSpaces(m[1])],
  ];
  // Only inspect header/footer lines (top 5 lines + bottom 5 lines) so we don't match cited venues in Related Work!
  const headerFooterText = [
    ...lines.slice(0, 5).map(l => l.text),
    ...lines.slice(-5).map(l => l.text),
  ].join('\n');
  for (const [re, fmt] of venuePatterns) {
    const m = re.exec(headerFooterText);
    if (m) return fmt(m);
  }
  return '';
}

function yearFromArxiv(id) {
  const match = /^(?:[a-z-]+\/)?(\d{2})\d{2}/i.exec(id || '');
  return match ? (Number(match[1]) >= 91 ? '19' : '20') + match[1] : '';
}

function detectYear({ lines, fullText, arxivId, info }) {
  const stamp = /\barXiv\s*:\s*\S+(?:\s+\[[^\]]+\])?\s+\d{1,2}\s+[A-Za-z]{3,9}\s+((?:19|20)\d{2})\b/i.exec(fullText);
  if (stamp) return stamp[1];

  // Registrant numbers in a DOI are not dates (e.g. 10.1999/abc).
  const withoutDoi = text => text.replace(/\b10\.\d{4,9}\/\S+/g, '');
  const banner = withoutDoi([...lines.slice(0, 6), ...lines.slice(-6)].map(l => l.text).join('\n'));
  const copyright = /(?:©|\(c\)|copyright|published|accepted|cvpr|iccv|eccv|miccai|icra|iros|neurips|iclr|icml|aaai|ieee|springer|elsevier)[^\n]{0,40}?\b((?:19|20)\d{2})\b/i.exec(banner)
    || /\b((?:19|20)\d{2})\b[^\n]{0,40}?(?:ieee|springer|elsevier|acm|all\s+rights\s+reserved|author\(s\))/i.exec(banner);
  if (copyright) return copyright[1];
  if (arxivId) return yearFromArxiv(arxivId);

  const year = /\b(?:19|20)\d{2}\b/;
  return banner.match(year)?.[0] || withoutDoi(fullText).match(year)?.[0]
    || /^(?:D:\s*)?((?:19|20)\d{2})/.exec(info.CreationDate || info.ModDate || '')?.[1] || '';
}

function extractAbstractFromLines(lines) {
  const absIdx = lines.findIndex(l => /^(?:abstract|a\s*b\s*s\s*t\s*r\s*a\s*c\s*t)(?:$|[\s:.—\-])/i.test(l.text));
  if (absIdx === -1) return '';
  const parts = [];
  const firstRest = lines[absIdx].text.replace(/^(?:abstract|a\s*b\s*s\s*t\s*r\s*a\s*c\s*t)\s*[:.—\-]?\s*/i, '').trim();
  if (firstRest) parts.push(firstRest);
  for (let i = absIdx + 1; i < Math.min(lines.length, absIdx + 35); i++) {
    const t = lines[i].text;
    if (/^(?:1\.?|I\.?)\s+(?:introduction|background|preliminaries)\b/i.test(t)) break;
    if (/^(?:keywords|index\s+terms|ccs\s+concepts)\b/i.test(t)) break;
    if (HEADER_BOILERPLATE_RE.test(t)) continue;
    parts.push(t);
  }
  const joined = parts.join(' ').replace(/([A-Za-z])-\s+([a-z])/g, '$1$2');
  return collapseSpaces(joined).slice(0, 2500);
}

/**
 * Extract paper metadata heuristically from PDF Info dictionary + page 1 text items + filename fallback.
 */
export function extractLocalPdfMeta({ info = {}, firstPageItems = [], fileName = '', pageHeight = 0 } = {}) {
  const safeInfo = info && typeof info === 'object' ? info : {};
  const { lines, fullText, estimatedPageHeight } = groupFirstPageLines(firstPageItems, pageHeight);

  // Ignore citations in running text. Trust explicit identity fields, margin
  // stamps and complete filenames. Some legacy extractors omit coordinates.
  const stamp = /\barxiv\s*:\s*(\d{4}\.\d{4,5}(?:v\d+)?|[a-z.-]+\/\d{7}(?:v\d+)?)\b/i;
  const stem = String(fileName).replace(/^.*[\\/]/, '').replace(/\.pdf$/i, '');
  const fileId = /^(?:arxiv[-_\s]*)?(\d{4}\.\d{4,5}(?:v\d+)?)$/i.exec(stem);
  const infoText = [safeInfo.Title, safeInfo.Subject, safeInfo.Keywords].filter(s =>
    /^(?:arxiv[:\s]|doi[:\s]|https?:\/\/doi\.org\/|10\.\d{4,9}\/)/i.test(String(s || '').trim())).join('\n');
  const margin = firstPageItems.filter(item => {
    const t = item.transform;
    return /^arxiv\s*:/i.test(item.str?.trim()) && (!t || (Math.abs(t[1]) > Math.abs(t[0]) && Math.abs(t[4]) < 85));
  }).map(item => item.str).join(' ');
  let arxivId = normalizeArxivId(margin.match(stamp)?.[1] || infoText.match(stamp)?.[1] || fileId?.[1]);

  let doi = '';
  const footers = firstPageItems.filter(item => item.transform?.[5] < 65 &&
    /^(?:doi\s*:|https?:\/\/doi\.org\/)\s*\S+$/i.test(item.str?.trim())).map(item => item.str);
  const doiSearchSpace = [safeInfo.DOI, safeInfo.Custom?.DOI, infoText, ...footers].join('\n');
  const doiMatches = doiSearchSpace.replace(/(10\.\d{4,9}\/)\s+/g, '$1').match(/(?:https?:\/\/(?:dx\.)?doi\.org\/|doi\s*[:/]\s*)?(10\.\d{4,9}\/[-._;()/:A-Za-z0-9<>]+)/gi) || [];
  for (const rawDoi of doiMatches) {
    const parsed = parseIdentifier(rawDoi);
    if (!parsed) continue;
    if (parsed.type === 'arxiv') {
      if (!arxivId) arxivId = parsed.id;
      if (!doi && parsed.doi) doi = parsed.doi;
    } else if (parsed.type === 'doi') {
      doi = parsed.id;
      break;
    }
  }

  // 2. Title & Author extraction from page 1 layout
  const bodyH = median(lines.map(l => l.h));
  const stopIdx = lines.findIndex(l => SECTION_STOP_RE.test(l.text));
  const topLimitY = estimatedPageHeight * 0.55;
  const headerLines = lines.filter((l, i) => (stopIdx < 0 || i < stopIdx) && l.topY <= topLimitY).slice(0, 20);

  const titleCandidates = headerLines.filter(l => {
    if (l.text.length < 4) return false;
    if (!/[A-Za-z\u4e00-\u9fa5]/.test(l.text)) return false;
    if (HEADER_BOILERPLATE_RE.test(l.text)) return false;
    if (AFFILIATION_LINE_RE.test(l.text)) return false;
    return true;
  });

  let layoutTitle = '';
  let lastTitleLineIdx = -1;

  if (titleCandidates.length) {
    const maxH = Math.max(...titleCandidates.map(l => l.h));
    if (maxH >= 16 || maxH > bodyH * 1.12 || headerLines.some(l => l.h < maxH * 0.8)) {
      // Clear larger-font title lines
      const threshold = maxH * 0.86;
      const firstTitle = titleCandidates.find(l => l.h >= threshold);
      if (firstTitle) {
        const startIdx = headerLines.indexOf(firstTitle);
        const picked = [firstTitle];
        lastTitleLineIdx = startIdx;
        for (let i = startIdx + 1; i < headerLines.length; i++) {
          const cur = headerLines[i];
          const prev = picked[picked.length - 1];
          if (cur.h < threshold) break;
          if (cur.topY - prev.topY > maxH * 2.6) break;
          if (HEADER_BOILERPLATE_RE.test(cur.text) || SECTION_STOP_RE.test(cur.text)) break;
          picked.push(cur);
          lastTitleLineIdx = i;
        }
        layoutTitle = joinTitleLines(picked);
      }
    } else if (stopIdx > 0) {
      // Uniform-font PDF (e.g. minimal PDFs with same font size before "Abstract")
      const firstTitle = titleCandidates[0];
      const startIdx = headerLines.indexOf(firstTitle);
      const picked = [firstTitle];
      lastTitleLineIdx = startIdx;
      for (let i = startIdx + 1; i < Math.min(headerLines.length, startIdx + 3); i++) {
        const cur = headerLines[i];
        const prev = picked[picked.length - 1];
        if (cur.topY - prev.topY > prev.h * 1.9) break;
        if (HEADER_BOILERPLATE_RE.test(cur.text) || AFFILIATION_LINE_RE.test(cur.text) || /,|\band\b/i.test(cur.text)) break;
        picked.push(cur);
        lastTitleLineIdx = i;
      }
      layoutTitle = joinTitleLines(picked);
    }
  }

  const infoTitle = isValidInfoTitle(safeInfo.Title, fileName) ? collapseSpaces(safeInfo.Title) : '';
  const title = infoTitle || layoutTitle || cleanFileTitle(fileName);

  // 3. Authors right after the title block (before affiliations / Abstract)
  let layoutAuthors = '';
  if (lastTitleLineIdx !== -1 && lastTitleLineIdx + 1 < headerLines.length) {
    const titleFontH = headerLines[lastTitleLineIdx].h;
    const authorLines = [];
    for (let i = lastTitleLineIdx + 1; i < Math.min(headerLines.length, lastTitleLineIdx + 7); i++) {
      const l = headerLines[i];
      if (SECTION_STOP_RE.test(l.text) || HEADER_BOILERPLATE_RE.test(l.text)) break;
      if (AFFILIATION_LINE_RE.test(l.text)) {
        // Once we reach affiliation/email lines after at least one author line, stop collecting
        if (authorLines.length) break;
        continue;
      }
      if (/^[*†‡§¶∗]\s*\S/.test(l.text)) {
        if (authorLines.length) break;
        continue;
      }
      // Author font shouldn't exceed title font
      if (l.h > titleFontH * 1.05) continue;
      // Long prose sentences are likely abstract text without an "Abstract" heading
      if (l.text.length > 130 && /\.\s+[A-Z]/.test(l.text)) break;
      authorLines.push(l);
      if (authorLines.length >= 3) break;
    }
    layoutAuthors = parseAuthorLines(authorLines);
  }

  const infoAuthors = cleanInfoAuthor(safeInfo.Author);
  const authors = infoAuthors || layoutAuthors;

  const year = detectYear({ lines, fullText, arxivId, info: safeInfo });
  const venue = detectVenueFromPage(lines) || (arxivId ? 'arXiv' : '');
  const abstract = extractAbstractFromLines(lines);
  const primaryCategory = fullText.match(/\barxiv\s*:\s*\S+\s+\[([a-z.-]+)\]/i)?.[1] || '';
  const category = suggestCategory({ title, abstract, venue, primaryCategory });

  return {
    primaryCategory,
    url: parseIdentifier(arxivId || doi)?.url || '',
    title,
    authors,
    year,
    venue,
    doi,
    arxivId,
    abstract,
    category,
  };
}

export function escapeBibtex(str) {
  const special = { '\\': '\\textbackslash{}', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}' };
  return String(str ?? '').replace(/[\\{}&$#_%~^]/g, ch => special[ch] || '\\' + ch);
}

function escapeBibtexVerbatim(str) {
  return collapseSpaces(str).replace(/[{}\\]/g, '');
}

function splitPaperAuthors(authorsStr) {
  const s = collapseSpaces(authorsStr);
  if (!s) return [];
  if (/^[A-Za-zÀ-ž'’-]+,\s+[A-Za-zÀ-ž'’.-]+$/.test(s)) return [s]; // Family, Given
  if (s.includes(';')) {
    return s.split(/\s*;\s*/).map(x => collapseSpaces(x)).filter(Boolean);
  }
  if (/\s+and\s+/i.test(s)) {
    const andParts = s.split(/\s+and\s+/i).map(x => collapseSpaces(x)).filter(Boolean);
    // Check if already in BibTeX "Last, First and Last, First" style
    const looksLastFirst = andParts.every(p => {
      const commas = p.split(',');
      return commas.length <= 2 && (commas.length === 1 || !/\s/.test(commas[0].trim()));
    });
    if (looksLastFirst) return andParts;
  }
  return s.split(/\s*(?:,|，|\band\b|&)\s*/i).map(x => collapseSpaces(x)).filter(Boolean);
}

function toAsciiWord(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

export function buildCitekey(paper, usedKeys = null) {
  const p = paper || {};
  const authors = splitPaperAuthors(p.authors);
  let surname = '';
  if (authors.length) {
    const first = authors[0];
    if (first.includes(',')) {
      surname = toAsciiWord(first.split(',')[0]);
    } else {
      const tokens = first.split(/\s+/).filter(Boolean);
      surname = toAsciiWord(tokens[tokens.length - 1]);
    }
  }
  if (!surname) surname = p.arxivId ? 'arxiv' : 'paper';

  const year = String(p.year || '').match(/\b(?:18|19|20)\d{2}\b/)?.[0] || yearFromArxiv(p.arxivId);

  const titleWords = String(p.title || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .match(/[a-z0-9]+/g) || [];
  const keyword = titleWords.find(w => w.length >= 3 && !CITEKEY_STOPWORDS.has(w))
    || titleWords.find(w => !CITEKEY_STOPWORDS.has(w))
    || titleWords[0]
    || '';

  const base = `${surname}${year}${keyword}` || 'paper';
  if (!usedKeys) return base;
  if (!usedKeys.has(base)) {
    usedKeys.add(base);
    return base;
  }
  // Disambiguate colliding keys: zhang2026surgicala, zhang2026surgicalb, ..., zhang2026surgical27
  for (let i = 0; i < 26; i++) {
    const candidate = base + String.fromCharCode(97 + i);
    if (!usedKeys.has(candidate)) {
      usedKeys.add(candidate);
      return candidate;
    }
  }
  let n = 2;
  while (usedKeys.has(`${base}${n}`)) n++;
  const candidate = `${base}${n}`;
  usedKeys.add(candidate);
  return candidate;
}

const CONFERENCE_VENUE_RE = /\b(?:proc\.?|proceedings|conf\.?|conference|symposium|workshop|annual\s+meeting|cvpr|iccv|eccv|miccai|icra|iros|neurips|nips|icml|iclr|aaai|ijcai|acl|emnlp|naacl|kdd|siggraph|chi|uist|ismr|ipcai|isbi|ipmi|midl|bmvc|wacv|3dv|icassp|interspeech)\b/i;

function detectBibtexType(paper) {
  const venue = collapseSpaces(paper && paper.venue);
  if (!venue || /^arxiv\b/i.test(venue) || /\b(?:preprint|biorxiv|medrxiv)\b/i.test(venue)) {
    return 'misc';
  }
  if (paper.workType === 'journal-article') return 'article';
  if (paper.workType === 'proceedings-article' || CONFERENCE_VENUE_RE.test(venue)) return 'inproceedings';
  return 'article';
}

/**
 * Generate a formatted BibTeX entry for a single paper.
 */
export function paperToBibtex(paper, { citekey = '', usedKeys = null } = {}) {
  const p = paper || {};
  const key = citekey || buildCitekey(p, usedKeys);
  const entryType = detectBibtexType(p);
  const authors = splitPaperAuthors(p.authors);
  const arxivId = normalizeArxivId(p.arxivId) || normalizeArxivId(p.url);
  const doi = normalizeDoi(p.doi);
  const venue = collapseSpaces(p.venue);
  const yearMatch = /\b(18\d{2}|19\d{2}|20\d{2})\b/.exec(String(p.year || ''));
  const year = yearMatch ? yearMatch[1] : collapseSpaces(p.year) || yearFromArxiv(arxivId);

  const fields = [];
  if (p.title) fields.push(['title', escapeBibtex(collapseSpaces(p.title))]);
  if (authors.length) fields.push(['author', escapeBibtex(authors.join(' and '))]);
  if (entryType === 'article' && venue) fields.push(['journal', escapeBibtex(venue)]);
  if (entryType === 'inproceedings' && venue) fields.push(['booktitle', escapeBibtex(venue)]);
  if (year) fields.push(['year', escapeBibtex(year)]);
  if (arxivId) {
    fields.push(['eprint', escapeBibtexVerbatim(arxivId)]);
    fields.push(['archivePrefix', 'arXiv']);
    if (p.primaryCategory) fields.push(['primaryClass', escapeBibtexVerbatim(p.primaryCategory)]);
  }
  if (doi) fields.push(['doi', escapeBibtexVerbatim(doi)]);
  const url = safeURL(p.url) || parseIdentifier(arxivId || doi)?.url;
  if (url) fields.push(['url', escapeBibtexVerbatim(url)]);
  if (p.abstract) fields.push(['abstract', escapeBibtex(collapseSpaces(p.abstract))]);

  const body = fields.map(([k, v]) => `  ${k} = {${v}}`).join(',\n');
  return `@${entryType}{${key},\n${body}\n}`;
}

/**
 * Generate a multi-entry .bib string with guaranteed collision-free citekeys.
 */
export function papersToBibtex(papers) {
  const list = Array.isArray(papers) ? papers.filter(Boolean) : [];
  const usedKeys = new Set();
  return list.map(p => paperToBibtex(p, { usedKeys })).join('\n\n');
}
