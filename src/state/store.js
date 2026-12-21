// Persistence, Dropbox local-directory sync (`serve.py` -> `data/`), IndexedDB fallback,
// and local-only API key isolation (`localStorage['paper-reading-keys-v2']`).
import { emptyState, normalize, newPaper } from './schema.js';
import { migrate, isV1State } from './migrate.js';
import { demoPaper } from '../data/demo-paper.js';
import {
  hasIndexedDB,
  setDbStorageMode,
  setDbApiBase,
  stateWithoutKeys,
  dbGetAppStateWithMeta,
  dbPutAppState,
  dbMigrateLocalFilesToServer,
} from './db.js';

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

export function writeLocalApiKeys(state) {
  const ls = getLocalStorage();
  if (!ls) return;
  const keys = Object.fromEntries(Object.entries(state.settings.ai.providers).map(
    ([id, cfg]) => [id, { apiKey: String(cfg.apiKey || '') }],
  ));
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
  if (st && (st.demoDismissed || st.research || st.name)) return true;
  return false;
}

function readLocalStorageCandidate() {
  const ls = getLocalStorage();
  let raw = null, source = 'fresh', migratedFromV1 = false, corrupt = false, savedAt = 0, hadLegacyInlineKey = false;
  if (!ls) return { state: null, source, migratedFromV1, corrupt, savedAt, hadLegacyInlineKey };

  try {
    const v2 = ls.getItem(KEY_V2);
    if (v2) {
      raw = JSON.parse(v2);
      source = 'v2';
      try {
        const meta = JSON.parse(ls.getItem(KEY_META_V2) || 'null');
        if (meta && typeof meta.savedAt === 'number') savedAt = meta.savedAt;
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
  return { state, source: state ? source : 'fresh', migratedFromV1, corrupt, savedAt, hadLegacyInlineKey };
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

function writeLocalFallbackCache(json, savedAt) {
  const ls = getLocalStorage();
  if (!ls || json.length >= MAX_LOCALSTORAGE_BYTES ||
      new TextEncoder().encode(json).length >= MAX_LOCALSTORAGE_BYTES) return false;
  try {
    ls.setItem(KEY_V2, json);
    if (savedAt) ls.setItem(KEY_META_V2, JSON.stringify({ savedAt }));
    return true;
  } catch {
    return false; // A small fallback copy is optional.
  }
}

function removeStaleCache() {
  try {
    const ls = getLocalStorage();
    ls?.removeItem(KEY_V2);
    ls?.removeItem(KEY_META_V2);
  } catch {}
}

async function migrateLegacyKeys(state, local, idb) {
  if (!local.hadLegacyInlineKey) return;
  try {
    writeLocalApiKeys(state);
  } catch (err) {
    if (err.name !== 'QuotaExceededError' || !hasIndexedDB() || idb.error) throw err;
    // A v2 snapshot may already occupy the entire localStorage quota. Confirm
    // that the records are durable before making space for the key-only entry.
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
  const res = await fetch(`${apiBase}/api/storage/state`, { cache: 'no-store' });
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
    method: 'PUT', headers, body: jsonPayload,
    keepalive: globalThis.document?.visibilityState === 'hidden' && new Blob([jsonPayload]).size < 64000,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.message || body?.error || `HTTP ${res.status}`);
  }
  return res.headers.get('ETag') || undefined;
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
  _pendingRemoteJson: null,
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
    await this.flush();
    this._remoteReady = false;
    this.syncStatus = 'idle';
    this.lastSyncedAt = null;
    this.lastSaveError = null;

    const local = readLocalStorageCandidate();
    const [status, idb] = await Promise.all([
      probeDropboxServer(),
      dbGetAppStateWithMeta().catch(error => ({ error })),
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
      // Rescue inline legacy keys before a directory or IndexedDB copy wins.
      await migrateLegacyKeys(this.state, local, idb);
      if (idb.state && (!local.state || idb.savedAt >= local.savedAt)) {
        try {
          this.state = finalizeState(migrate(idb.state));
          this.loadInfo.source = 'indexeddb';
          this.loadInfo.migratedFromV1 = false;
        } catch (err) {
          // A valid directory snapshot can still restore a broken browser cache.
          idb.error = err;
        }
      }

      if (status) {
        const remote = await readRemoteState();
        this._etag = remote.etag;
        if (remote.state) {
          this.state = finalizeState(remote.state);
          this.loadInfo.source = 'dropbox-local';
          this.loadInfo.migratedFromV1 = false;
          this._synced();
        } else {
          // Never publish a potentially incomplete migration after an IDB read error.
          if (idb.error) throw idb.error;
          if (hasMeaningfulUserData(this.state)) {
            await dbMigrateLocalFilesToServer();
            this._etag = await putRemoteStateImmediate(serializeState(this.state), this._etag);
            this.loadInfo.migratedToDropbox = true;
            this._synced();
          }
        }
        this._remoteReady = true;
        await this._cacheState(serializeState(this.state), false);
      } else {
        if (idb.error) throw idb.error;
        if (this.loadInfo.source === 'indexeddb' && !local.hadLegacyInlineKey) {
          this._synced(idb.savedAt || Date.now());
        } else {
          await this._cacheState(serializeState(this.state), true);
          this.loadInfo.migratedToIndexedDB = !!local.state && hasIndexedDB() && !this.lastSaveError;
        }
      }
    } catch (err) {
      this._failed(err);
    }
    return this.state;
  },

  _synced(at = Date.now()) {
    this.lastSaveError = null;
    this.syncStatus = 'synced';
    this.lastSyncedAt = new Date(at).toISOString();
    this.notify('sync');
  },

  _failed(err) {
    this.lastSaveError = err;
    this.syncStatus = 'error';
    this.notify('save-failed', err);
    return { ok: false, error: err };
  },

  _cacheState(json, primary) {
    const savedAt = Date.now();
    const wrote = writeLocalFallbackCache(json, savedAt);
    const revision = ++this._revision;
    if (!hasIndexedDB()) {
      if (primary && !wrote && typeof window !== 'undefined') throw new Error('浏览器存储不可用');
      return;
    }
    const write = () => dbPutAppState(JSON.parse(json), savedAt);
    // Preserve the order of rapid edits and only report the newest write.
    const pending = Promise.resolve(this._idbWritePromise).then(write);
    this._idbWritePromise = pending.then(() => {
      if (revision !== this._revision) return;
      if (!wrote) removeStaleCache();
      if (primary) this._synced(savedAt);
    }).catch(err => {
      if (primary && revision === this._revision) this._failed(err);
    });
    return this._idbWritePromise;
  },

  // Keep the existing synchronous result. Async failures also reach subscribers.
  save() {
    try {
      writeLocalApiKeys(this.state);
      const json = serializeState(this.state);
      const remote = this.storageMode === 'dropbox-local';
      if (remote && !this._remoteReady) throw new Error('本地目录尚未成功读取或迁移，请检查后重新加载。');
      this.lastSaveError = null;
      this.syncStatus = 'syncing';
      this._cacheState(json, !remote);
      if (remote) this._scheduleRemoteSave(json);
      else if (!hasIndexedDB()) this.syncStatus = 'idle';
      this.notify('save');
      return { ok: true };
    } catch (err) {
      return this._failed(err);
    }
  },

  _scheduleRemoteSave(jsonPayload) {
    this._pendingRemoteJson = jsonPayload;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this._flushRemoteQueue(), REMOTE_DEBOUNCE_MS);
  },

  _flushRemoteQueue() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    if (this._inFlightPromise || this._pendingRemoteJson === null) return this._inFlightPromise;
    const payload = this._pendingRemoteJson;
    this._pendingRemoteJson = null;
    this._inFlightPromise = putRemoteStateImmediate(payload, this._etag)
      .then(etag => {
        this._etag = etag;
        if (this._pendingRemoteJson === null) this._synced();
      })
      .catch(err => this._failed(err))
      .finally(() => {
        this._inFlightPromise = null;
        if (this._pendingRemoteJson !== null && !this._saveTimer) this._flushRemoteQueue();
      });
    return this._inFlightPromise;
  },

  async flush() {
    while (this._inFlightPromise || this._pendingRemoteJson !== null) await this._flushRemoteQueue();
    await this._idbWritePromise;
  },

  async reloadFromLocalDir() {
    try {
      if (this._pendingRemoteJson !== null || this._inFlightPromise) {
        await this.flush();
        if (this.lastSaveError) return { ok: false, error: this.lastSaveError };
      }
      const revision = this._revision;
      const remote = await readRemoteState();
      if (revision !== this._revision || this._pendingRemoteJson !== null || this._inFlightPromise) {
        return { ok: false, error: new Error('读取时发生了新的编辑，请稍后重试。') };
      }
      if (!remote.state) return { ok: true, empty: true };
      this._etag = remote.etag;
      this._remoteReady = true;
      this.state = finalizeState(remote.state);
      this._cacheState(serializeState(this.state), false);
      this._synced();
      this.notify('reload');
      return { ok: true, empty: false };
    } catch (err) {
      this.lastSaveError = err;
      this.syncStatus = 'error';
      return { ok: false, error: err };
    }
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

// Best-effort flush if page hides while a 250ms debounce is pending.
if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('visibilitychange', () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && store._pendingRemoteJson !== null) {
      store.flush();
    }
  });
  globalThis.addEventListener('pagehide', () => {
    if (store._pendingRemoteJson !== null) store.flush();
  });
}

export function paperById(id) { return store.state.papers.find(p => p.id === id) || null; }
export function reviewFor(paperId) {
  const r = store.state.reviews[paperId];
  if (r) return r;
  const fresh = { paperId, human: { summary: '', takeaways: '', gaps: '' }, ai: null, legacy: null, savedAt: null, draftAt: null };
  store.state.reviews[paperId] = fresh;
  return fresh;
}
