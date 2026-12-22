// Dual-mode file & app-state storage:
// - 'dropbox-local' mode: reads/writes `/api/storage/files/<bucket>/<key>` (falling back to IndexedDB on network errors).
// - 'indexeddb' mode: stores files and full `app_state` in browser IndexedDB (DB version 4, no 5 MB cap).
import { sha256Hex } from '../domain/sha256.js';

export const DB_NAME = 'paper-reading-files';
export const DB_VERSION = 4;

const STORE = 'pdf';
const THUMBS = 'thumbs';
const TEXTS = 'texts';
const TRANSLATIONS = 'translations';
export const APP_STATE = 'app_state';

const APP_STATE_KEY = 'paper-reading-v2';
const MIGRATION_RECEIPT = 'migration:receipt';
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
      const store = tx.objectStore(Array.isArray(name) ? name[0] : name);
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

async function remotePut(bucket, id, value, createOnly = false, prior = null) {
  const binary = isBinary(bucket);
  const res = await fetch(fileUrl(bucket, id), {
    method: 'PUT',
    headers: { ...(prior ? { 'If-Match': '"' + prior + '"' } : createOnly ? { 'If-None-Match': '*' } : {}), 'Content-Type': binary ? 'application/octet-stream' : 'application/json; charset=utf-8' },
    body: binary ? value : JSON.stringify(value),
  });
  if (createOnly && res.status === 412) {
    const previous = await fetch(fileUrl(bucket, id), {cache:'no-store'});
    if (previous.ok) {
      const a = new Uint8Array(await previous.arrayBuffer());
      const b = new Uint8Array(await (binary ? value : new Blob([JSON.stringify(value)])).arrayBuffer());
      if (a.length === b.length && a.every((v,i) => v === b[i])) return;
    }
    throw Object.assign(new Error('同名文件已变化，已保留两边的数据，请检查后重试'), { status: 412 });
  }
  if (!res.ok) throw new Error(`本地目录文件写入失败（HTTP ${res.status}）`);
}

// Translation batches can finish while the state PUT is in flight.
const localWrites = new Set();
export const dbFlushLocalFiles = () => Promise.all(localWrites);
let localFileRevision = 0;
export const dbFileRevision = () => localFileRevision;

async function putFile(bucket, id, value, createOnly = false) {
  if (storageMode !== 'dropbox-local') {
    const write = idbPut(bucket, id, value);
    localWrites.add(write);
    try {
      const result = await write;
      localFileRevision++;
      return result;
    } finally { localWrites.delete(write); }
  }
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
export async function dbRecovery() {
  if (!hasIndexedDB()) return null;
  const recovery = await idbGet(APP_STATE, 'recovery');
  const files = await withStore('readonly', s =>
    s.getAll(IDBKeyRange.bound('conflict:', 'conflict:￿')), APP_STATE);
  if (!files.length) return recovery;
  for (const file of files) {
    if (file.local instanceof Blob) {
      file.local = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file.local);
      });
    }
  }
  return { ...recovery, fileConflicts: files };
}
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

// Keep the confirmed ID map outside the outbox so a late tab can use it
// after the originating tab has acknowledged all pending writes.
export const dbMigrationReceipt = () => idbGet(APP_STATE, MIGRATION_RECEIPT);
export const dbSaveMigrationReceipt = receipt => idbPut(APP_STATE, MIGRATION_RECEIPT, receipt);

// A migration checkpoint must never write an older snapshot over live edits.
export const dbStageMigration = entry => idbPut(APP_STATE, 'pending:' + entry.writer, entry);

export function dbAcknowledge(entry) {
  return withStore('readwrite', s => {
    const key = 'pending:' + entry.writer;
    const req = s.get(key);
    req.onsuccess = () => { if (req.result?.seq === entry.seq) s.delete(key); };
  }, APP_STATE);
}

// Track each destination independently. A state receipt says nothing about
// translation batches completed since the state PUT. Persist the attempted
// digest as well, in case the browser closes before receiving a file response.
async function migrateFile({ writer, confirmed }, bucket, id, value, conflicts) {
  const key = 'migration:file:' + writer + ':' + bucket + '/' + id;
  const bytes = isBinary(bucket) ? new Uint8Array(await value.arrayBuffer())
    : new TextEncoder().encode(JSON.stringify(value));
  const digest = sha256Hex(bytes);
  const version = await idbGet(APP_STATE, key);
  if (version?.skipped === digest) return false;
  let prior = version?.confirmed;
  async function conflict() {
    // Until the library has a receipt, a collision could mean a different
    // library owns this key. Keep the original create-only protection.
    if (!confirmed) throw new Error('目录文件已被修改，已保留两边的数据');
    const path = bucket + '/' + id;
    await idbPut(APP_STATE, 'conflict:' + path, { path, local: value, at: Date.now() });
    await idbPut(APP_STATE, key, { confirmed: prior, skipped: digest });
    conflicts.push(path);
    return false;
  }
  if (version?.pending) {
    const response = await fetch(fileUrl(bucket, id), { cache: 'no-store' });
    if (response.ok) {
      const current = sha256Hex(new Uint8Array(await response.arrayBuffer()));
      if (current === version.pending) prior = current;
      else if (current !== prior) return conflict();
    } else if (response.status === 404) {
      prior = null;
    } else throw new Error('无法核对上次文件上传');
  }
  if (prior !== digest) {
    await idbPut(APP_STATE, key, { confirmed: prior, pending: digest });
    try { await remotePut(bucket, id, value, true, prior); }
    catch (error) {
      if (error.status === 412) return conflict();
      throw error;
    }
  }
  if (version?.confirmed !== digest || version?.pending) {
    await idbPut(APP_STATE, key, { confirmed: digest });
  }
  return prior !== digest;
}

export async function dbMigrateLocalFilesToServer(state, files = {}, migration = null) {
  const conflicts = [];
  if (!hasIndexedDB()) return { migrated: 0, conflicts };
  let migrated = 0;
  for (const bucket of FILE_BUCKETS) {
    const name = bucket === THUMBS ? 'events' : 'papers';
    for (const {id} of state[name]) {
      const key = files[name]?.[id] ?? id;
      const value = await idbGet(bucket, key);
      if (value == null) continue;
      if (migration) {
        if (!await migrateFile(migration, bucket, id, value, conflicts)) continue;
      } else await remotePut(bucket, id, value, true);
      if (key !== id) await idbPut(bucket, id, value);
      migrated++;
    }
  }
  return { migrated, conflicts };
}

// Only a collision at an existing PDF key needs an asynchronous byte check.
// Keep this exact transaction active until the Blob is read. A separate
// read-only transaction could race a deletion or replacement at the same ID.
function verifyExistingPdf(store, blob, files, owner, finish, fail) {
  const mismatch = Error('已有文件与论文记录或所选 PDF 不一致，未覆盖。请核对原件');
  if (!owner || !owner.hash || owner.hash !== files.hash || blob?.size !== files.create.size ||
      (owner.size && owner.size !== blob.size)) return fail(mismatch);
  const deadline = Date.now() + 30000;
  let bytes, failed = false;
  blob.arrayBuffer().then(buffer => { bytes = new Uint8Array(buffer); }, () => { failed = true; });
  const check = () => {
    try {
      if (failed || Date.now() >= deadline) throw Error('已有 PDF 读取失败，未覆盖。请稍后重试');
      if (!bytes) {
        store.getKey(APP_STATE_KEY).onsuccess = check;
        return;
      }
      if (sha256Hex(bytes) !== files.hash) throw mismatch;
      finish();
    } catch (error) { fail(error); }
  };
  check();
}

// Serialize concurrent static tabs with the IndexedDB transaction itself.
// Advancing the old-page cursor without its rows would lose them on a crash.
export async function dbUpdateStatic(update, entry, staged = [], files = null) {
  let failure;
  return withStore('readwrite', s => {
    const read = s.get(APP_STATE_KEY);
    const meta = s.get(APP_STATE_META_KEY);
    const persisted = staged.map(e => s.get('pending:' + e.writer));
    const pdf = files && s.transaction.objectStore(STORE);
    const existing = files?.create && pdf.get(files.id);
    const keys = files?.checkLinks && pdf.getAllKeys();
    const cursor = s.get('legacy-v3');
    let next;
    const fail = err => {
      failure = err;
      try { s.transaction.abort(); } catch { /* already aborted */ }
    };
    const finish = () => {
      s.put(stateWithoutKeys(next.state), APP_STATE_KEY);
      s.put({savedAt: Date.now(), linked:false}, APP_STATE_META_KEY);
      if (next.cursor) s.put(next.cursor, 'legacy-v3');
      if (entry) s.put(entry, 'pending:' + entry.writer);
    };
    cursor.onsuccess = () => {
      try {
        if (meta.result?.linked) throw new Error('已连接本地目录，请重新加载');
        const retry = [];
        staged.forEach((e,i) => {
          const known = persisted[i].result;
          if (known && known.seq >= e.seq) return;
          retry.push({ base: known?.state || e.base, state: e.state, form: e.form });
          s.put(e, 'pending:' + e.writer);
        });
        next = update(read.result, cursor.result, retry);
        // A single transaction serializes ownership, the file and its graph.
        // JSON can never confer ownership of a file. An absent key also
        // invalidates a stale flag, without losing the expected hash.
        if (keys) {
          const present = new Set(keys.result);
          for (const paper of next.state.papers) {
            if (paper.hasPdf && !present.has(paper.id)) paper.hasPdf = false;
          }
        }
        if (files?.create) {
          const paper = next.state.papers.find(p => p.id === files.id);
          if (!paper?.hasPdf || paper.hash !== files.hash) throw Error('PDF 关联已改变');
          if (existing.result !== undefined) {
            const owner = read.result.papers.find(p => p.id === files.id);
            return verifyExistingPdf(s, existing.result, files, owner, finish, fail);
          }
          pdf.add(files.create, files.id);
        } else if (files?.remove) {
          if (next.state.papers.some(p => p.id === files.id)) throw Error('论文仍在使用');
          for (const name of [STORE, TEXTS, TRANSLATIONS]) s.transaction.objectStore(name).delete(files.id);
          for (const id of files.thumbs) s.transaction.objectStore(THUMBS).delete(id);
        }
        finish();
      } catch (err) { fail(err); }
    };
    return () => next.state;
  }, files ? [APP_STATE, ...FILE_BUCKETS] : APP_STATE).catch(err => {
    throw failure || err;
  });
}
