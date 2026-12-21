// Dual-mode file & app-state storage:
// - 'dropbox-local' mode: reads/writes `/api/storage/files/<bucket>/<key>` (falling back to IndexedDB on network errors).
// - 'indexeddb' mode: stores files and full `app_state` in browser IndexedDB (DB version 4, no 5 MB cap).
export const DB_NAME = 'paper-reading-files';
export const DB_VERSION = 4;

const STORE = 'pdf';
const THUMBS = 'thumbs';
const TEXTS = 'texts';
const TRANSLATIONS = 'translations';
export const APP_STATE = 'app_state';

const APP_STATE_KEY = 'paper-reading-v2';
const APP_STATE_META_KEY = 'paper-reading-meta';
export const FILE_BUCKETS = [STORE, THUMBS, TEXTS, TRANSLATIONS];
const VALID_KEY_RE = /^[A-Za-z0-9._-]+$/;

let storageMode = 'indexeddb';
let apiBase = '';

export function hasIndexedDB() {
  try {
    return typeof globalThis.indexedDB !== 'undefined' && Boolean(globalThis.indexedDB);
  } catch {
    return false;
  }
}

export function setDbStorageMode(mode) {
  storageMode = mode === 'dropbox-local' ? 'dropbox-local' : 'indexeddb';
}

export function getDbStorageMode() {
  return storageMode;
}

export function setDbApiBase(base) {
  apiBase = String(base || '').replace(/\/+$/, '');
}

function open() {
  if (!hasIndexedDB()) return Promise.reject(new Error('IndexedDB 不可用'));
  return new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      for (const name of [...FILE_BUCKETS, APP_STATE]) {
        if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name);
      }
    };
    let blocked = false;
    req.onsuccess = () => {
      if (blocked) req.result.close();
      else resolve(req.result);
    };
    req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
    req.onblocked = () => { blocked = true; reject(new Error('IndexedDB 被其他标签页占用')); };
  });
}

async function withStore(mode, fn, name = STORE) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(name, mode);
      const store = tx.objectStore(name);
      let result;
      try { result = fn(store); } catch (err) { reject(err); return; }
      tx.oncomplete = () => resolve(typeof result === 'function' ? result() : result?.result);
      tx.onerror = () => reject(tx.error || new Error('IndexedDB 事务失败'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务中止'));
    });
  } finally {
    db.close();
  }
}

const idbPut = (bucket, id, val) => withStore('readwrite', s => s.put(val, id), bucket);
const idbGet = (bucket, id) => withStore('readonly', s => s.get(id), bucket);
const idbDelete = (bucket, id) => withStore('readwrite', s => s.delete(id), bucket);
const idbKeys = bucket => withStore('readonly', s => s.getAllKeys(), bucket);

function fileUrl(bucket, id) {
  const key = String(id);
  if (!VALID_KEY_RE.test(key) || key === '.' || key.includes('..')) {
    throw new Error('无效的本地文件标识');
  }
  return `${apiBase}/api/storage/files/${bucket}/${key}`;
}

function isBinary(bucket) {
  return bucket === STORE || bucket === THUMBS;
}

async function remotePut(bucket, id, value, createOnly = false) {
  const binary = isBinary(bucket);
  const res = await fetch(fileUrl(bucket, id), {
    method: 'PUT',
    headers: { ...(createOnly ? { 'If-None-Match': '*' } : {}), 'Content-Type': binary ? 'application/octet-stream' : 'application/json; charset=utf-8' },
    body: binary ? value : JSON.stringify(value),
  });
  if (createOnly && res.status === 412) {
    const previous = await fetch(fileUrl(bucket, id), {cache:'no-store'});
    if (previous.ok) {
      const a = new Uint8Array(await previous.arrayBuffer());
      const b = new Uint8Array(await (binary ? value : new Blob([JSON.stringify(value)])).arrayBuffer());
      if (a.length === b.length && a.every((v,i) => v === b[i])) return;
    }
    throw new Error('同名文件已变化，已保留两边的数据，请检查后重试');
  }
  if (!res.ok) throw new Error(`本地目录文件写入失败（HTTP ${res.status}）`);
}

async function putFile(bucket, id, value, createOnly = false) {
  if (storageMode !== 'dropbox-local') return idbPut(bucket, id, value);
  // A failed upload must reach the import flow so it can roll back the paper.
  await remotePut(bucket, id, value, createOnly);
  if (hasIndexedDB()) await idbPut(bucket, id, value).catch(() => {});
  return id;
}

async function getFile(bucket, id) {
  if (storageMode !== 'dropbox-local') return idbGet(bucket, id);
  const url = fileUrl(bucket, id);
  try {
    const res = await fetch(url, { cache: 'no-store' });
    // The file may have been deleted on the other machine.
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`本地目录文件读取失败（HTTP ${res.status}）`);
    return await (isBinary(bucket) ? res.blob() : res.json());
  } catch (err) {
    const cached = hasIndexedDB() ? await idbGet(bucket, id).catch(() => undefined) : undefined;
    if (cached !== undefined) return cached;
    throw err;
  }
}

async function deleteFile(bucket, id, etag, clearTranslation = false) {
  if (storageMode !== 'dropbox-local') return idbDelete(bucket, id);
  const res = await fetch(fileUrl(bucket, id), { method: 'DELETE', headers: etag ? { 'If-Match': etag, ...(clearTranslation ? { 'X-Clear-Translation': '1' } : {}) } : {} });
  if (!res.ok) throw new Error(`本地目录文件删除失败（HTTP ${res.status}）`);
  if (hasIndexedDB()) await idbDelete(bucket, id).catch(() => {});
}

export const dbPut = (id, blob, createOnly = false) => putFile(STORE, id, blob, createOnly);
export const dbGet = id => getFile(STORE, id);
export const dbDelete = id => deleteFile(STORE, id);
export const dbKeys = () => hasIndexedDB() ? idbKeys(STORE) : Promise.resolve([]);

// Small JPEG thumbnails of captured figure regions, keyed by event id.
export const dbPutThumb = (id, blob) => putFile(THUMBS, id, blob);
export const dbGetThumb = id => getFile(THUMBS, id);
export const dbDeleteThumb = id => deleteFile(THUMBS, id);

// Extracted page texts ({ pages: string[], at }) keyed by paper id.
export const dbPutText = (id, obj) => putFile(TEXTS, id, obj);
export const dbGetText = id => getFile(TEXTS, id);
export const dbDeleteText = id => deleteFile(TEXTS, id);

// Paragraph translations ({ map: { [textKey]: zh }, meta }) keyed by paper id.
export const dbPutTranslation = (id, obj) => putFile(TRANSLATIONS, id, obj);
export const dbGetTranslation = id => getFile(TRANSLATIONS, id);
export const dbDeleteTranslation = (id, etag) => deleteFile(TRANSLATIONS, id, etag, true);

// Everything stored for one paper.
export async function dbDeletePaperFiles(id, etag, thumbs = []) {
  for (const bucket of [STORE, TEXTS, TRANSLATIONS]) await deleteFile(bucket, id, etag);
  for (const thumb of thumbs) await deleteFile(THUMBS, thumb, etag);
}

// Keep the last uncertain transaction outside the active state. This copy is
// exportable and never replayed as a deletion after an ambiguous response.
export const dbRecovery = () => hasIndexedDB() ? idbGet(APP_STATE, 'recovery') : null;
export const dbSaveRecovery = data => idbPut(APP_STATE, 'recovery', data);

// Full application state persistence in IndexedDB (v4 `app_state` store).
// Shallow-copy only the branches that carry credentials. Enforce the same
// boundary for direct IndexedDB writes and serialized directory snapshots.
export function stateWithoutKeys(state) {
  if (!state?.settings?.ai) return state;
  const ai = { ...state.settings.ai };
  if ('apiKey' in ai) ai.apiKey = '';
  ai.providers = Object.fromEntries(Object.entries(ai.providers || {}).map(
    ([id, cfg]) => [id, { ...cfg, apiKey: '' }],
  ));
  return { ...state, settings: { ...state.settings, ai } };
}

export async function dbGetAppState() {
  if (!hasIndexedDB()) return undefined;
  return idbGet(APP_STATE, APP_STATE_KEY);
}

export async function dbGetAppStateWithMeta() {
  if (!hasIndexedDB()) return { state: null, savedAt: 0 };
  return withStore('readonly', s => {
    const state = s.get(APP_STATE_KEY);
    const meta = s.get(APP_STATE_META_KEY);
    return () => ({ state: state.result || null, savedAt: meta.result?.savedAt || 0, linked: meta.result?.linked });
  }, APP_STATE);
}

export async function dbPutAppState(state, savedAt = Date.now(), linked = false, entry = null) {
  if (!hasIndexedDB()) return;
  return withStore('readwrite', s => {
    s.put(stateWithoutKeys(state), APP_STATE_KEY);
    s.put({ savedAt, linked }, APP_STATE_META_KEY);
    if (entry) s.put(entry, 'pending:' + entry.writer);
  }, APP_STATE);
}

// Keep a separate durable outbox for each tab. An old response may only
// acknowledge the exact version it sent, never a later edit.
export function dbPending() {
  return withStore('readonly', s => s.getAll(IDBKeyRange.bound('pending:', 'pending:￿')), APP_STATE);
}

// A migration checkpoint must never write an older snapshot over live edits.
export const dbStageMigration = entry => idbPut(APP_STATE, 'pending:' + entry.writer, entry);

export function dbAcknowledge(entry) {
  return withStore('readwrite', s => {
    const key = 'pending:' + entry.writer;
    const req = s.get(key);
    req.onsuccess = () => { if (req.result?.seq === entry.seq) s.delete(key); };
  }, APP_STATE);
}

export async function dbMigrateLocalFilesToServer(state, files = {}, confirmed = null) {
  if (!hasIndexedDB()) return { migrated: 0 };
  // A follow-up edit must not upload a confirmed PDF again. New papers,
  // attachments added to metadata-only rows and new events still carry files.
  const papers = new Set(confirmed?.papers.filter(p => p.hasPdf).map(p => p.id));
  const events = new Set(confirmed?.events.map(e => e.id));
  let migrated = 0;
  for (const bucket of FILE_BUCKETS) {
    const name = bucket === THUMBS ? 'events' : 'papers';
    for (const {id} of state[name]) {
      if ((name === 'events' ? events : papers).has(id)) continue;
      const key = files[name]?.[id] ?? id;
      const value = await idbGet(bucket, key);
      if (value == null) continue;
      await remotePut(bucket, id, value, true);
      if (key !== id) await idbPut(bucket, id, value);
      migrated++;
    }
  }
  return { migrated };
}
