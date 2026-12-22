// Persistence, Dropbox local-directory sync (`serve.py` -> `data/`), IndexedDB fallback,
// and local-only API key isolation (`localStorage['paper-reading-keys-v2']`).
import { stagedNotes, stageChanges, acknowledgeNotes, backupNotes } from './legacy-observer.js';
import { consumeLegacy, observeNotes, recoverySummary } from './legacy-inbox.js';
import { sha256Hex } from '../domain/sha256.js';
import { reconcile, prepareMigration, remapMigration, applySnapshot } from './reconcile.js';
import { emptyState, normalize, newPaper, uid } from './schema.js';
import { migrate, isV1State } from './migrate.js';
import { demoPaper } from '../data/demo-paper.js';
import {
  hasIndexedDB,
  setDbStorageMode,
  setDbApiBase,
  stateWithoutKeys,
  dbGetAppStateWithMeta, dbUpdateStatic,
  dbPutAppState,
  dbMigrateLocalFilesToServer, dbPending, dbAcknowledge, dbSaveRecovery, dbStageMigration,
  dbMigrationReceipt, dbSaveMigrationReceipt, dbFileRevision, dbFlushLocalFiles,
} from './db.js';

export const KEY_STATIC = 'paper-reading-static-v4';
export const KEY_V2 = 'paper-reading-v2';
export const KEY_V1 = 'paper-reading-v1';
export const KEY_KEYS_V2 = 'paper-reading-keys-v2';
export const KEY_META_V2 = 'paper-reading-meta-v2';

const MAX_LOCALSTORAGE_BYTES = 4 * 1024 * 1024; // 4 MB best-effort fallback cap
const REMOTE_DEBOUNCE_MS = 250;
const STATUS_TIMEOUT_MS = 1200;

const listeners = new Set();
let apiBase = '';

function getLocalStorage() {
  try {
    return typeof globalThis.localStorage !== 'undefined' && globalThis.localStorage ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function setStoreApiBase(base) {
  apiBase = String(base || '').replace(/\/+$/, '');
  setDbApiBase(apiBase);
}

// Serialize once per save to freeze the snapshot before queued writes begin.
function serializeState(state) {
  return JSON.stringify(stateWithoutKeys(state));
}

export function stripApiKeys(state) {
  return JSON.parse(serializeState(state));
}

export function readLocalApiKeys() {
  const ls = getLocalStorage();
  if (!ls) return null;
  try {
    const raw = ls.getItem(KEY_KEYS_V2);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeLocalApiKeys(state, previous) {
  const ls = getLocalStorage();
  if (!ls) {
    if (Object.values(state.settings.ai.providers).some(p => p.apiKey)) throw new Error('浏览器无法保存本机密钥');
    return;
  }
  const keys = Object.fromEntries(Object.entries(state.settings.ai.providers).map(
    ([id, cfg]) => [id, { apiKey: String(cfg.apiKey || '') }],
  ));
  if (previous) {
    const stored = readLocalApiKeys();
    // Unchanged password fields belong to the current local slot, not to
    // the old settings form. Never copy a cleared value back from that form.
    for (const [id, key] of Object.entries(keys)) {
      if (previous[id] === key.apiKey) key.apiKey = stored?.[id]?.apiKey || '';
    }
  }
  const json = JSON.stringify(keys);
  const existing = ls.getItem(KEY_KEYS_V2);
  if (existing === json) return;
  try {
    ls.setItem(KEY_KEYS_V2, json);
  } catch (err) {
    // A full localStorage with no keys to persist must not block IndexedDB saves.
    if (existing || Object.values(keys).some(cfg => cfg.apiKey)) throw err;
  }
}

export function mergeLocalApiKeys(state) {
  const stored = readLocalApiKeys();
  for (const [id, cfg] of Object.entries(state.settings.ai.providers)) {
    const key = stored?.[id]?.apiKey;
    // An explicitly cleared local key takes precedence over a stale legacy copy.
    if (typeof key === 'string') cfg.apiKey = key;
  }
  return state;
}

export function hasMeaningfulUserData(state) {
  if (!state || typeof state !== 'object') return false;
  if (Array.isArray(state.papers) && state.papers.some(p => p && !p.demo)) return true;
  if (Array.isArray(state.notes) && state.notes.length > 0) return true;
  if (Array.isArray(state.events) && state.events.length > 0) return true;
  if (Array.isArray(state.knowledge) && state.knowledge.length > 0) return true;
  if (Array.isArray(state.sessions) && state.sessions.length > 0) return true;
  if (state.reviews && typeof state.reviews === 'object') {
    for (const r of Object.values(state.reviews)) {
      if (!r) continue;
      if (r.ai || r.legacy) return true;
      if (r.human && (r.human.summary || r.human.takeaways || r.human.gaps)) return true;
    }
  }
  const st = state.settings;
  if (st && (st.demoDismissed || st.research || st.name || st.pdfNight || (st.theme && st.theme !== 'light'))) return true;
  return false;
}

function readLocalStorageCandidate() {
  let original;
  const ls = getLocalStorage();
  let linked = false, raw = null, source = 'fresh', migratedFromV1 = false, corrupt = false, savedAt = 0, hadLegacyInlineKey = false;
  if (!ls) return { state: null, source, migratedFromV1, corrupt, savedAt, hadLegacyInlineKey };

  try {
    const v2 = original = ls.getItem(KEY_V2);
    if (v2) {
      raw = JSON.parse(v2);
      source = 'v2';
      try {
        const meta = JSON.parse(ls.getItem(KEY_META_V2) || 'null');
        if (meta && typeof meta.savedAt === 'number') savedAt = meta.savedAt;
        linked = !!meta?.linked && meta.length === v2.length;
      } catch {}
    }
  } catch {
    corrupt = true;
    try { ls.setItem(KEY_V2 + '.corrupt-' + Date.now(), ls.getItem(KEY_V2) || ''); } catch {}
  }

  if (!raw) {
    try {
      const v1 = ls.getItem(KEY_V1);
      if (v1) {
        const parsed = JSON.parse(v1);
        if (isV1State(parsed)) {
          raw = parsed;
          source = 'v1';
          migratedFromV1 = true;
        }
      }
    } catch {}
  }

  let state = null;
  if (raw) {
    try {
      state = migrate(raw);
      const ai = raw.settings?.ai;
      hadLegacyInlineKey = !!ai?.apiKey || Object.values(ai?.providers || {}).some(cfg => cfg?.apiKey);
    } catch {
      corrupt = true;
      state = null;
    }
  }
  return { original, state, linked, source: state ? source : 'fresh', migratedFromV1, corrupt, savedAt, hadLegacyInlineKey };
}

function finalizeState(candidateState) {
  const state = candidateState || emptyState();
  if (!state.papers.length && !state.settings.demoDismissed) state.papers.push(newPaper(demoPaper()));
  mergeLocalApiKeys(state);
  // A page closed mid-stream leaves events in 'streaming'; surface them as interrupted.
  for (const e of state.events) {
    if (e.status === 'streaming') {
      e.status = 'error';
      e.error = e.error || '上次生成被中断';
    }
  }
  return state;
}

function writeLocalFallbackCache(json, savedAt, linked = false, separate = false) {
  const ls = getLocalStorage();
  if (!ls || json.length >= MAX_LOCALSTORAGE_BYTES ||
      new TextEncoder().encode(json).length >= MAX_LOCALSTORAGE_BYTES) return false;
  try {
    if (separate) {
      ls.setItem(KEY_STATIC, JSON.stringify({ savedAt, state: JSON.parse(json) }));
      return true;
    }
    ls.setItem(KEY_V2, json);
    if (savedAt) ls.setItem(KEY_META_V2, JSON.stringify({ savedAt, linked, length: json.length }));
    return true;
  } catch {
    return false; // A small fallback copy is optional.
  }
}

// An already-loaded old page can put its original inline keys back on any
// save. Redact only that exact old graph, never replace it with the v4 graph.
// Recovery does not depend on delivery (or ordering) of storage events.
function redactLegacy(original) {
  const ls = getLocalStorage();
  if (!original || !ls) return;
  const raw = JSON.parse(original);
  const ai = raw?.settings?.ai;
  if (!ai?.apiKey && !Object.values(ai?.providers || {}).some(x => x?.apiKey)) return;
  const clean = serializeState(raw);
  if (ls.getItem(KEY_V2) === original) ls.setItem(KEY_V2, clean);
}

async function migrateLegacyKeys(state, local, idb, separate) {
  if (!local.hadLegacyInlineKey) return;
  try {
    writeLocalApiKeys(state);
    if (separate) redactLegacy(local.original);
  } catch (err) {
    if (err.name !== 'QuotaExceededError' || !hasIndexedDB() || idb.error) throw err;
    // A v2 snapshot may already occupy the entire localStorage quota. Confirm
    // that the records are durable before making space for the key-only entry.
    if (separate) throw err;
    if (!idb.state || local.savedAt > idb.savedAt) await dbPutAppState(state);
    const ls = getLocalStorage();
    const original = ls.getItem(KEY_V2);
    ls.removeItem(KEY_V2);
    try {
      writeLocalApiKeys(state);
    } catch (retryError) {
      if (original) ls.setItem(KEY_V2, original);
      throw retryError;
    }
    ls.removeItem(KEY_META_V2);
  }
}

async function probeDropboxServer(timeoutMs = STATUS_TIMEOUT_MS) {
  if (typeof globalThis.fetch !== 'function') return null;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => { try { if (ctrl) ctrl.abort(); } catch {} }, timeoutMs);
  try {
    const res = await globalThis.fetch(`${apiBase}/api/storage/status`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data && data.ok && data.mode === 'dropbox-local' ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function readRemoteState() {
  const res = await fetch(`${apiBase}/api/storage/state`, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`无法读取 state.json（HTTP ${res.status}）`);
  const raw = await res.json();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('state.json 格式错误');
  if (raw.empty === true && Object.keys(raw).length === 1) return { state: null, etag: null };
  // Never accept keys from a file, even if state.json was manually edited.
  const state = migrate(raw);
  for (const cfg of Object.values(state.settings.ai.providers)) cfg.apiKey = '';
  return { state, etag: res.headers.get('ETag') || undefined };
}

async function putRemoteStateImmediate(jsonPayload, etag) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (etag === null) headers['If-None-Match'] = '*';
  else if (etag) headers['If-Match'] = etag;
  const res = await fetch(`${apiBase}/api/storage/state`, {
    method: 'PUT', headers, body: jsonPayload, signal: AbortSignal.timeout(20000),
    keepalive: new Blob([jsonPayload]).size < 64000,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw Object.assign(new Error(body?.message || body?.error || `HTTP ${res.status}`), {status: res.status});
  }
  return res.headers.get('ETag') || undefined;
}

export const PENDING = 'paper-reading-pending:';

function localJournal() {
  const rows = [];
  const ls = getLocalStorage();
  if (ls) {
    for (let i = 0; i < ls.length; i++) {
      const key = ls.key(i);
      if (key?.startsWith(PENDING)) rows.push(JSON.parse(ls.getItem(key)));
    }
  }
  return rows;
}

async function pendingEntries() {
  const rows = hasIndexedDB() ? await dbPending() : [];
  rows.push(...localJournal());
  const latest = new Map();
  for (const e of rows) if (e && !(latest.get(e.writer)?.seq >= e.seq)) latest.set(e.writer, e);
  return [...latest.values()].sort((a,b) => a.at - b.at);
}

async function acknowledge(entry) {
  if (hasIndexedDB()) await dbAcknowledge(entry);
  const ls = getLocalStorage(), key = PENDING + entry.writer;
  if (JSON.parse(ls?.getItem(key) || 'null')?.seq <= entry.seq) ls.removeItem(key);
}

// Unlinked snapshots from one browser are successive versions of one library.
// Freeze the first batch separately from the editable outbox. A failed or
// unacknowledged request can then resume with its original receipt and ID map.
async function stageMigration(entry) {
  if (hasIndexedDB()) return dbStageMigration(entry);
  const storage = getLocalStorage();
  if (!storage) throw new Error('无法保存首次迁移副本');
  storage.setItem(PENDING + entry.writer, JSON.stringify(entry));
}

const MIGRATION_RECEIPT = 'paper-reading-migration-receipt';

async function migrationReceipt(remote) {
  const receipt = hasIndexedDB() ? await dbMigrationReceipt()
    : JSON.parse(getLocalStorage()?.getItem(MIGRATION_RECEIPT) || 'null');
  if (receipt && remote.state?.syncApplied?.[receipt.writer] >= receipt.seq) return receipt;
}

async function rememberMigration({ writer, seq, migration }) {
  const receipt = { writer, seq, renames: migration.renames, covered: migration.covered };
  if (hasIndexedDB()) await dbSaveMigrationReceipt(receipt);
  else getLocalStorage()?.setItem(MIGRATION_RECEIPT, JSON.stringify(receipt));
}

// Each tab journals its own delta relative to its starting library. Older
// versions only stored whole snapshots, already reflected in the live cache.
function mergeUnlinked(snapshot, changes, initial = false) {
  const interrupted = new Map(snapshot.events.filter(e => e.status === 'error').map(e => [e.id, e]));
  // The live cache may already be a descendant of every queued edit.
  // Start the first import at the earliest baseline, then advance in order.
  if (initial) snapshot = changes.find(e => e.tabBase)?.base || snapshot;
  for (const entry of changes) {
    if (!entry.tabBase) continue;
    // Advance this writer only when freezing its contribution. A retry of
    // an older checkpoint has not yet incorporated intervening edits.
    if (entry.writer === store._writer && entry.seq === store._revision) store._base = entry.state;
    // An older queued snapshot must not restart a stream interrupted on load.
    const events = entry.state.events.map(e =>
      e.status === 'streaming' && interrupted.has(e.id) ? interrupted.get(e.id) : e);
    snapshot = reconcile(entry.base, { ...entry.state, events }, snapshot);
  }
  return snapshot;
}

async function migrateLibrary(changes, checkpoint, snapshot, remote) {
  const covered = Object.fromEntries(changes.map(e => [e.writer, e.seq]));
  if (!checkpoint) {
    snapshot = mergeUnlinked(snapshot, changes, true);
    // Preserve the existing receipt for an imported legacy backup. Static
    // sessions already have a durable writer ID independent of normalization.
    const writer = changes.length ? 'migration-' + changes[0].writer
      : 'legacy-' + sha256Hex(new TextEncoder().encode(JSON.stringify(snapshot)));
    checkpoint = { writer, seq: 1, at: Date.now(), migration: { covered },
      state: snapshot, base: emptyState(), staticFiles: true };
  }
  remote = await publish(checkpoint, remote);
  const later = changes.filter(e => e.seq > (checkpoint.migration.covered[e.writer] || 0));
  if (later.length) {
    // The first write is now confirmed. Later changes are a three-way update
    // against its locally contributed rows, never a second independent import.
    const { renames } = checkpoint.migration;
    const base = remapMigration(checkpoint.state, renames).state;
    const oldSnapshot = later.findLast(e => !e.tabBase)?.state;
    snapshot = mergeUnlinked(oldSnapshot || checkpoint.state, later);
    checkpoint = { ...checkpoint, seq: checkpoint.seq + 1, at: Date.now(),
      state: snapshot, base, migration: { covered, renames } };
    remote = await publish(checkpoint, remote);
  }
  if (checkpoint.migration.renames) await rememberMigration(checkpoint);
  return { remote, checkpoint };
}

// A sibling tab already confirmed the import. Rebase its remaining siblings'
// edits using their own writer IDs, preserving the original collision map.
async function followMigration(receipt, changes, remote, snapshot) {
  const later = changes.filter(e => e.seq > (receipt.covered[e.writer] || 0));
  if (!later.length && snapshot) await resumeFiles(receipt, snapshot, remote.state);
  for (const entry of later) {
    const { state } = await resumeFiles(receipt, entry.state, remote.state, entry.base);
    const base = remapMigration(entry.base, receipt.renames).state;
    remote = await publish({ ...entry, base, state, staticFiles: false }, remote);
  }
  return remote;
}

// A state receipt can predate a translation batch. Upload for surviving
// rows and new local rows, never for records deleted by another client.
async function resumeFiles({ writer, renames }, snapshot, directory, base) {
  const mapped = remapMigration(snapshot, renames);
  const uploads = {};
  for (const name of ['papers', 'events']) {
    const existing = new Set(directory[name].map(row => row.id));
    const before = base && new Set(base[name].map(row => row.id));
    uploads[name] = mapped.state[name].filter(row =>
      existing.has(row.id) || (before && !before.has(mapped.files[name][row.id])));
  }
  const { conflicts } = await dbMigrateLocalFilesToServer(uploads, mapped.files, { writer, confirmed: true });
  if (conflicts.length) {
    store.loadInfo.fileConflict = true;
    store.notify('file-conflict');
  }
  return mapped;
}

// Re-read after a failed compare-and-swap. Receipts make an ambiguous
// response safe to retry, even if the user has since deleted migrated rows.
async function publish(entry, remote) {
  for (let i = 0; i < 4; i++) {
    if (remote.state?.syncApplied?.[entry.writer] >= entry.seq) {
      if (entry.migration?.renames) {
        await resumeFiles({ writer: entry.writer, renames: entry.migration.renames }, entry.state, remote.state);
      }
      return remote;
    }
    let local = entry.state, files;
    if (entry.migration) {
      if (entry.seq === 1) {
        entry.migration.renames = prepareMigration(local, remote.state, entry.migration.renames);
      }
      await stageMigration(entry);
      ({ state: local, files } = remapMigration(local, entry.migration.renames));
    }
    if (entry.staticFiles) await dbMigrateLocalFilesToServer(local, files, entry.migration && entry);
    const state = reconcile(entry.base, local, remote.state);
    state.syncApplied = { ...state.syncApplied, [entry.writer]: entry.seq };
    try {
      const etag = await putRemoteStateImmediate(serializeState(state), remote.etag);
      return { state, etag };
    } catch (err) {
      if (err.status !== 412 || i === 3) throw err;
      remote = await readRemoteState();
    }
  }
}

export const store = {
  state: emptyState(),
  storageMode: 'indexeddb',
  storageDataDir: 'data',
  syncStatus: 'idle',
  lastSyncedAt: null,
  lastSaveError: null,
  loadInfo: {
    source: 'fresh',
    migratedFromV1: false,
    migratedToDropbox: false,
    migratedToIndexedDB: false,
    corrupt: false,
  },

  _saveTimer: null,
  _pending: null,
  _inFlightPromise: null,
  _idbWritePromise: null,

  _revision: 0,
  _remoteReady: false,
  _etag: undefined,

  load() {
    const local = readLocalStorageCandidate();
    this.state = finalizeState(local.state);
    this.loadInfo = {
      source: local.source,
      migratedFromV1: local.migratedFromV1,
      migratedToDropbox: false,
      migratedToIndexedDB: false,
      corrupt: local.corrupt,
    };
    try {
      if (local.hadLegacyInlineKey) writeLocalApiKeys(this.state);
      if (local.source !== 'v2' || local.hadLegacyInlineKey) {
        writeLocalFallbackCache(serializeState(this.state), local.savedAt);
      }
    } catch (err) { this._failed(err); }
    return this.state;
  },

  async init() {
    await this._inFlightPromise;
    clearTimeout(this._saveTimer);
    clearTimeout(this._retryTimer);
    this._writer = uid();
    this._predecessors = [];
    this._revision = 0;
    this._initializing = true;
    this._pending = null;
    this._retryDelay = 1500;
    this._staticBase = null;
    this._staticError = null;
    this._linked = false;
    this._remoteReady = false;
    this._etag = null;
    this.syncStatus = 'idle';
    this.lastSyncedAt = this.lastSaveError = null;
    const local = readLocalStorageCandidate();
    const [status, idb] = await Promise.all([
      probeDropboxServer(), dbGetAppStateWithMeta().catch(error => ({error})),
    ]);
    this.storageMode = status ? 'dropbox-local' : 'indexeddb';
    this.storageDataDir = status?.dataDir || 'data';
    setDbStorageMode(this.storageMode);
    this.loadInfo = {
      source: local.source, migratedFromV1: local.migratedFromV1,
      migratedToDropbox: false, migratedToIndexedDB: false, corrupt: local.corrupt,
    };
    this.state = finalizeState(local.state);
    try {
      const separate = !status && !local.linked && !idb.linked && hasIndexedDB();
      if (separate) this._staticError = new Error('旧版记录尚未导入，请重新加载');
      await migrateLegacyKeys(this.state, local, idb, separate);
      const useIdb = idb.state && (!local.state || idb.savedAt >= local.savedAt);
      if (useIdb) {
        this.state = finalizeState(migrate(idb.state));
        this.loadInfo.source = 'indexeddb';
      }
      if (idb.error) throw idb.error;
      this._linked = !!(useIdb ? idb.linked : local.linked);
      if (separate) {
        let cached;
        try { cached = JSON.parse(getLocalStorage()?.getItem(KEY_STATIC) || 'null'); }
        catch { this.loadInfo.corrupt = true; }
        const ls = getLocalStorage();
        const batch = stagedNotes(ls);
        const incoming = local.source === 'v2' && local.state ? stripApiKeys(local.state) : null;
        const initial = stripApiKeys(this.state);
        // A synchronous per-writer journal survives an interrupted ordinary
        // save. Never replay an unconfirmed destructive commit this way.
        const staged = localJournal().filter(e => e?.staticSave && e.legacy && e.tabBase);
        const merged = await dbUpdateStatic((live, cursor, interrupted) => {
          let current = live || initial;
          if (cached?.state && !live) current = stripApiKeys(migrate(cached.state));
          for (const edit of interrupted) current = reconcile(edit.base, edit.state, current, edit.form);
          this.loadInfo.firstLegacy = !cursor && !live && !!incoming && hasMeaningfulUserData(incoming);
          const latest = consumeLegacy(current, incoming, cursor);
          return observeNotes(latest.state, latest.cursor, batch.map(x=>x.row));
        }, null, staged);
        acknowledgeNotes(ls,batch);
        this.state = finalizeState(migrate(merged));
        this._staticBase = stripApiKeys(this.state);
        this._staticError = null;
        if (readLocalApiKeys()) redactLegacy(getLocalStorage()?.getItem(KEY_V2));
      }
      this._base = stripApiKeys(this.state);
      this._rememberKeys();
      if (status) {
        // The live graph still uses browser IDs until the remapped library is
        // acknowledged. A directory file with that ID may belong to someone else.
        if (!this._linked && hasMeaningfulUserData(this.state)) setDbStorageMode('indexeddb');
        await this._connect();
      } else {
        if (!this._linked) {
          // Walk only the contiguous chain fully inherited by this page.
          // Keep other branches and any in-flight checkpoint independent.
          const entries = await pendingEntries();
          let inherited = this._base;
          for (const prev of entries.reverse()) {
            if (!prev.legacy || !prev.tabBase || serializeState(prev.state) !== serializeState(inherited)) break;
            this._predecessors.push({ writer: prev.writer, seq: prev.seq });
            inherited = prev.base;
          }
        }
        if (!this._staticBase) await this._cache(stripApiKeys(this.state));
        this._synced();
        this._retry();
      }
    } catch (err) {
      this._failed(err);
      this._retry();
    } finally { this._initializing = false; }
    return this.state;
  },

  async recoverOldNotes(raw) {
    if (!this._staticBase || this._linked || this._staticError) throw Error('仅支持已完成升级的浏览器资料');
    await this.flush();
    const revision = this._revision;
    let summary;
    const merged = await dbUpdateStatic((live,cursor) => {
      const rows = backupNotes(raw,live);
      const result = observeNotes(live,cursor,rows,'backup');
      summary = recoverySummary(live,result.state,rows);
      return result;
    });
    if (revision !== this._revision) throw Error('已写入，请刷新核对正在编辑的内容');
    this._staticBase = structuredClone(merged);
    applySnapshot(this.state, mergeLocalApiKeys(merged));
    this._rememberKeys();
    this.notify('sync');
    return summary;
  },

  _rememberKeys() {
    this._keys = JSON.stringify(Object.fromEntries(
      Object.entries(this.state.settings.ai.providers).map(([id,p]) => [id, p.apiKey || ''])));
  },

  _synced() {
    this.lastSaveError = null;
    this.syncStatus = 'synced';
    this.lastSyncedAt = new Date().toISOString();
    this._retryDelay = 1500;
    this.notify('sync');
  },

  _failed(error) {
    const first = !this.lastSaveError;
    this.lastSaveError = error;
    this.syncStatus = 'error';
    if (first) this.notify('save-failed', error);
    return { ok: false, error };
  },

  // The ordinary cache can be refreshed by any tab. The per-writer journal
  // survives a stale cache, a lost PUT response, and another tab's cache writes.
  _cache(snapshot, entry = null) {
    const now = Date.now();
    if (this._staticError) return Promise.reject(this._staticError);
    const separate = !!this._staticBase && this.storageMode === 'indexeddb' && !this._linked;
    const wrote = !separate && writeLocalFallbackCache(JSON.stringify(snapshot), now, this._linked);
    let journaled = !entry;
    const ls = getLocalStorage();
    if (entry && ls) {
      try {
        const value = JSON.stringify(entry);
        if (value.length < MAX_LOCALSTORAGE_BYTES) {
          ls.setItem(PENDING + entry.writer, value);
          journaled = true;
        }
      } catch {} // IndexedDB transaction below is independent of LS quota.
    }
    const inherited = entry?.legacy && this._predecessors;
    const write = async () => {
      if (separate) {
        // A different v4 tab may have imported old-page edits while this
        // reader stayed open. Commit only this tab's changes to the live graph.
        const base = this._staticBase;
        let conflict = false;
        const committed = await dbUpdateStatic(live => {
          const state = !live || (!entry?.form && serializeState(live) === serializeState(base))
            ? snapshot : reconcile(base, snapshot, live, entry?.form);
          conflict = (state.syncConflicts?.length || 0) > (live?.syncConflicts?.length || 0);
          return { state };
        }, entry);
        if (conflict) this.notify('conflict');
        this._staticBase = snapshot;
        writeLocalFallbackCache(serializeState(committed), now, false, true);
      } else if (hasIndexedDB()) {
        try { await dbPutAppState(snapshot, now, this._linked, entry); }
        catch (error) { if (!wrote || !journaled) throw error; }
      } else if (typeof window !== 'undefined' && (!wrote || !journaled)) {
        throw new Error('浏览器没有可用的本机存储');
      }
      // Only retire the exact inherited revision after its successor is durable.
      if (inherited?.length) {
        const others = (await pendingEntries()).filter(e => e.writer !== entry.writer);
        const covered = others.every(e => inherited.some(p => p.writer === e.writer && p.seq === e.seq));
        if (covered) for (const prev of inherited) await acknowledge(prev);
        this._predecessors = [];
      }
    };
    const pending = Promise.resolve(this._idbWritePromise).then(write, write);
    this._idbWritePromise = pending.catch(() => {});
    return pending;
  },

  async _connect() {
    // Only one tab may choose the first checkpoint / mapping and consume
    // the shared outbox at a time. Re-read both after acquiring the lock.
    const locks = globalThis.navigator?.locks;
    if (locks) return locks.request('paper-reading-connect', () => this._connectLocked());
    return this._connectLocked();
  },

  async _connectLocked() {
    await this._idbWritePromise;
    let remote = await readRemoteState();
    const revision = this._revision;
    const fileRevision = dbFileRevision();
    const pending = await pendingEntries();
    const entries = pending.filter(e => !e.migration);
    const changes = entries.filter(e => e.legacy);
    const snapshot = stripApiKeys(this.state);
    let checkpoint = pending.find(e => e.migration);
    if (checkpoint || changes.length || (!this._linked && hasMeaningfulUserData(snapshot))) {
      const receipt = !checkpoint && await migrationReceipt(remote);
      if (receipt) {
        remote = await followMigration(receipt, changes, remote, this._linked ? null : snapshot);
      } else {
        ({ remote, checkpoint } = await migrateLibrary(changes, checkpoint, snapshot, remote));
      }
      this.loadInfo.migratedToDropbox = true;
    }
    for (const entry of entries) {
      if (entry.legacy) continue;
      remote = await publish(entry, remote);
      if (entry.staticFiles) this.loadInfo.migratedToDropbox = true;
    }
    await dbFlushLocalFiles();
    if (this._revision !== revision || dbFileRevision() !== fileRevision) return this._connectLocked();
    this._remoteReady = true;
    this._linked = true;
    this._pending = null;
    this.storageMode = 'dropbox-local';
    setDbStorageMode(this.storageMode);
    if (remote.state) {
      this.loadInfo.source = 'dropbox-local';
      this.state = finalizeState(structuredClone(remote.state));
    }
    this._etag = remote.etag;
    this._base = stripApiKeys(this.state);
    this._rememberKeys();
    await this._cache(this._base);
    for (const entry of entries) await acknowledge(entry);
    if (checkpoint) await acknowledge(checkpoint);
    this._synced();
  },

  _entry(state) {
    return { writer: this._writer ||= uid(), seq: ++this._revision, at: Date.now(),
      state, base: this._base || emptyState(), etag: this._etag,
      tabBase: !this._linked, staticFiles: !this._linked || this.storageMode !== 'dropbox-local', legacy: !this._linked };
  },

  // Callers that announce success must await durable, or use commit() for a
  // destructive operation. A queued request is not a directory acknowledgement.
  save(form = null) {
    try {
      const previous = this._keys;
      this._rememberKeys();
      if (this._keys !== previous) {
        try {
          writeLocalApiKeys(this.state, previous && JSON.parse(previous));
          mergeLocalApiKeys(this.state);
          this._rememberKeys();
        }
        catch (err) { this._keys = previous; throw err; }
      }
      const entry = this._entry(stripApiKeys(this.state));
      const remote = this.storageMode === 'dropbox-local';
      if (this._staticBase && !remote && !this._linked) {
        entry.staticSave = true;
        if (form) entry.form = form;
      }
      const durable = this._cache(entry.state, entry);
      this._pending = entry;
      this.syncStatus = 'syncing';
      this.notify('save');
      durable.then(() => {
        if (this._pending === entry && !remote) this._synced();
      }).catch(err => this._failed(err));
      if (remote && !this._remoteReady) throw new Error('本地目录尚未成功读取，已暂停同步');
      if (remote) {
        clearTimeout(this._saveTimer);
        this._saveTimer = setTimeout(() => this.flush(), REMOTE_DEBOUNCE_MS);
      }
      return { ok: true, durable };
    } catch (err) { return this._failed(err); }
  },

  get staticLibrary() {
    return !!this._staticBase && !this._linked && this.storageMode === 'indexeddb';
  },

  async latestSnapshot() {
    if (!this.staticLibrary) return this.state;
    await this.flush();
    const { state, linked } = await dbGetAppStateWithMeta();
    if (!state || linked || this._staticError) throw Error('请先检查本机保存状态');
    return state;
  },

  async refreshStatic() {
    if (!this.staticLibrary || this.lastSaveError) return;
    const revision = this._revision;
    const current = await this.latestSnapshot();
    if (this._revision !== revision) return;
    this._staticBase = stripApiKeys(current);
    applySnapshot(this.state, mergeLocalApiKeys(structuredClone(current)));
    this._rememberKeys();
    this.notify('sync');
  },

  // Execute a guarded operation against the committed graph. In particular
  // do not prepare an unconfirmed deletion in the ordinary retry journal.
  async _commitStatic(change, signal, files) {
    if (this._staticError || this.lastSaveError) throw Error('请先核对上次保存结果');
    const entry = this._entry(null);
    const localBefore = stripApiKeys(this.state);
    this._transaction = true;
    try {
      const pending = dbUpdateStatic(live => {
        signal?.throwIfAborted();
        if (!live || entry.seq !== this._revision) throw Error('资料有变动，请重新核对');
        const draft = structuredClone(live);
        change(draft);
        entry.state = stateWithoutKeys(draft);
        return {state:entry.state};
      }, entry, [], files);
      const write = pending.then(committed => {
        // No LS replay of this operation, even if the previous ordinary
        // journal survives until another tab retires our IndexedDB entry.
        const ls = getLocalStorage(), key = PENDING + entry.writer;
        try {
          if (JSON.parse(ls?.getItem(key) || 'null')?.seq <= entry.seq) ls.removeItem(key);
        } catch { /* IndexedDB owns the confirmed revision. */ }
        this._staticBase = this._revision === entry.seq ? stripApiKeys(committed) : localBefore;
        writeLocalFallbackCache(serializeState(committed), Date.now(), false, true);
        if (this._revision === entry.seq) {
          this._pending = entry;
          applySnapshot(this.state, mergeLocalApiKeys(structuredClone(committed)));
          this._rememberKeys();
          this._synced();
          this.notify('save');
        }
      });
      this._idbWritePromise = write.catch(() => {});
      await write;
    } finally {
      this._transaction = false;
    }
  },

  // Stage membership changes away from live objects. No background retry of
  // deletes: a stale precondition must be shown to the user for a fresh decision.
  async commit(change, signal, operation) {
    await this.flush();
    if (this._transaction || this._connecting) throw new Error('另一项保存尚未完成，请稍后重试');
    const remote = this.storageMode === 'dropbox-local';
    if (remote && (!this._remoteReady || this._pending)) throw new Error('请先完成同步');
    if (operation && !remote) {
      if (!this.staticLibrary) throw Error('本机资料尚未准备好');
      return this._commitStatic(change, signal, operation.files);
    }
    const before = stripApiKeys(this.state);
    const draft = structuredClone(before);
    change(draft);
    signal?.throwIfAborted();
    this._transaction = true;
    const revision = ++this._revision;
    try {
      if (remote) {
        try {
          this._etag = await putRemoteStateImmediate(serializeState(draft), this._etag);
          if (!this._etag) throw new Error('缺少目录写入确认');
        } catch (error) {
          if (hasIndexedDB()) await dbSaveRecovery({before, draft, at: Date.now()});
          this._failed(error);
          throw error;
        }
        this._base = draft;
      } else {
        const entry = this._entry(draft);
        await this._cache(draft, entry);
        if (this._revision === entry.seq) this._pending = entry;
      }
      const next = this._revision > revision + (remote ? 0 : 1)
        ? reconcile(before, stripApiKeys(this.state), draft) : structuredClone(draft);
      applySnapshot(this.state, mergeLocalApiKeys(next));
      if (remote && this._pending) {
        this._pending = this._entry(stripApiKeys(this.state));
        await this._cache(this._pending.state, this._pending);
      } else {
        if (remote) await this._cache(draft);
        this._synced();
      }
      this.notify('save');
      return this._etag;
    } finally {
      this._transaction = false;
      if (remote && this._pending) this.flush();
    }
  },

  async flush() {
    clearTimeout(this._saveTimer);
    if (this._inFlightPromise) await this._inFlightPromise;
    await this._idbWritePromise;
    if (this.storageMode !== 'dropbox-local' || !this._remoteReady || this._transaction) return;
    if (this._inFlightPromise) return this._inFlightPromise;
    if (!this._pending) return;
    this._inFlightPromise = this._drain().catch(err => {
      this._failed(err);
      this._retry();
    }).finally(() => { this._inFlightPromise = null; });
    return this._inFlightPromise;
  },

  async _drain() {
    while (this._pending) {
      const entry = this._pending;
      const remote = await publish(entry, {state: this._base, etag: this._etag});
      this._etag = remote.etag;
      this._base = remote.state;
      if (this._pending !== entry) {
        // Edits made while PUT was in flight are relative to the last
        // snapshot sent, not the (possibly older) directory baseline.
        this._pending.base = entry.state;
        await this._cache(this._pending.state, this._pending);
        continue;
      }
      const hadConflicts = (this.state.syncConflicts || []).length;
      applySnapshot(this.state, mergeLocalApiKeys(structuredClone(remote.state)));
      this._rememberKeys();
      this._pending = null;
      await this._cache(this._base);
      await acknowledge(entry);
      if (this._base.syncConflicts?.length > hadConflicts) this.notify('conflict');
    }
    if (this.syncStatus === 'syncing' || this.lastSaveError) this._synced();
  },

  _retry() {
    if (typeof window === 'undefined') return;
    clearTimeout(this._retryTimer);
    this._retryTimer = setTimeout(() => this.resume(), this._retryDelay);
    this._retryDelay = Math.min(this._retryDelay * 2, 30000);
  },

  async resume() {
    if (this._initializing || this._transaction || this._connecting || this._inFlightPromise || !this.state || !this._writer) return;
    if (this._remoteReady) {
      if (this._pending) return this.flush();
      if (!document.querySelector('dialog[open], input:focus, textarea:focus')) await this.reloadFromLocalDir(true);
      return;
    }
    this._connecting = true;
    try {
      if (!await probeDropboxServer(10000)) return this._retry();
      await this._connect();
      this.notify('reload');
    } catch (error) {
      this._failed(error);
      this._retry();
    } finally { this._connecting = false; }
  },

  async reloadFromLocalDir(onlyChanged = false) {
    try {
      await this.flush();
      if (this._pending || this._transaction) throw this.lastSaveError || new Error('仍有待同步修改');
      const revision = this._revision;
      const remote = await readRemoteState();
      if (revision !== this._revision || this._transaction) return {ok:false, error:new Error('正在编辑')};
      if (!remote.state) return {ok:true, empty:true};
      if (onlyChanged && this._etag === remote.etag) return {ok:true};
      this._etag = remote.etag;
      this.state = finalizeState(remote.state);
      this._base = stripApiKeys(this.state);
      this._rememberKeys();
      await this._cache(this._base);
      this._synced();
      this.notify('reload');
      return {ok:true};
    } catch (error) { return this._failed(error); }
  },

  subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  notify(type, detail) { for (const fn of listeners) { try { fn(type, detail); } catch (err) { console.error(err); } } },

  replace(next) {
    // Backup records never supply keys. Keep this browser's credentials.
    const current = this.state.settings.ai.providers;
    this.state = normalize(next);
    for (const [id, cfg] of Object.entries(this.state.settings.ai.providers)) {
      cfg.apiKey = current[id]?.apiKey || '';
    }
    return this.save();
  },
};

if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('storage', async event => {
    if (event.key !== KEY_V2 || !store._staticBase || store._linked || !event.newValue ||
        event.storageArea !== getLocalStorage()) return;
    const ls = getLocalStorage();
    try {
      if (readLocalApiKeys()) redactLegacy(event.newValue);
      if (!stageChanges(ls,event.oldValue,event.newValue)) return;
      const batch = stagedNotes(ls);
      // Never refresh or mutate an active editor. A concurrent v4 save
      // reconciles against the live transaction in _cache.
      const merged = await dbUpdateStatic((live,cursor) =>
        observeNotes(live,cursor,batch.map(x=>x.row)));
      acknowledgeNotes(ls,batch);
      store.notify('legacy-updated');
      if (merged.syncConflicts?.length > (store.state.syncConflicts?.length || 0))
        store.notify('legacy-conflict');
    } catch (error) {
      store._failed(error);
      store.notify('legacy-failed');
    }
  });
  for (const event of ['online','focus']) globalThis.addEventListener(event, () => store.resume());
  globalThis.addEventListener('pagehide', () => { if (store._pending) store.flush(); });
}

export function paperById(id) { return store.state.papers.find(p => p.id === id) || null; }
export function reviewFor(paperId) {
  const r = store.state.reviews[paperId];
  if (r) return r;
  const fresh = { paperId, human: { summary: '', takeaways: '', gaps: '' }, ai: null, legacy: null, savedAt: null, draftAt: null };
  store.state.reviews[paperId] = fresh;
  return fresh;
}
