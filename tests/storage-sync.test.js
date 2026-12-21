import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  store,
  setStoreApiBase,
  KEY_V2,
  KEY_KEYS_V2,
  stripApiKeys,
  hasMeaningfulUserData,
} from '../src/state/store.js';
import {
  dbPut,
  dbGet,
  dbPutTranslation,
  dbGetTranslation,
  dbDeletePaperFiles,
} from '../src/state/db.js';
import { emptyState, newPaper } from '../src/state/schema.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE_PY = path.join(ROOT_DIR, 'serve.py');

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: k => { map.delete(String(k)); },
    clear: () => { map.clear(); },
  };
}

function rawHttpRequest(port, method, rawPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(body));
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: rawPath,
        headers: {
          ...(payload ? { 'Content-Length': String(payload.length) } : {}),
          ...headers,
        },
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function startServeProcess(dataDir, extraEnv = {}) {
  const proc = spawn('python3', [SERVE_PY, '0'], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      PAPER_READING_DATA_DIR: dataDir,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const port = await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`serve.py startup timed out. stdout=${stdout} stderr=${stderr}`));
    }, 5000);

    proc.stdout.on('data', chunk => {
      stdout += chunk.toString('utf8');
      const m = stdout.match(/http:\/\/localhost:(\d+)\//);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    proc.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    proc.on('exit', code => {
      clearTimeout(timer);
      reject(new Error(`serve.py exited early with code ${code}: ${stderr}`));
    });
  });

  return {
    proc,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      if (proc.exitCode !== null) return;
      await new Promise(resolve => {
        proc.once('exit', () => resolve());
        proc.kill('SIGTERM');
        setTimeout(() => {
          if (proc.exitCode === null) proc.kill('SIGKILL');
        }, 1500).unref();
      });
    },
  };
}

let tmpRoot;
let apiDataDir;
let mockArxivServer;
let mockArxivBase;
let server;

before(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'paper-reading-sync-test-'));
  apiDataDir = path.join(tmpRoot, 'dropbox-data');

  // Local mock arXiv PDF upstream so proxy validation is fast and deterministic offline.
  mockArxivServer = http.createServer((req, res) => {
    if (req.url === '/2301.12345v2.pdf' || req.url === '/cs-CV/0102034v1.pdf') {
      const pdfBytes = Buffer.from('%PDF-1.5\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': String(pdfBytes.length) });
      res.end(pdfBytes);
      return;
    }
    if (req.url === '/2501.00001.pdf') {
      res.writeHead(200, { 'Content-Length': 10000, Connection: 'close' });
      res.end('%PDF-1.5\npartial');
      return;
    }
    if (req.url === '/2402.00001.pdf') {
      const htmlBytes = Buffer.from('<html><body>CAPTCHA challenge</body></html>', 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': String(htmlBytes.length) });
      res.end(htmlBytes);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  await new Promise(resolve => mockArxivServer.listen(0, '127.0.0.1', resolve));
  const arxivAddr = mockArxivServer.address();
  mockArxivBase = `http://127.0.0.1:${arxivAddr.port}`;

  server = await startServeProcess(apiDataDir, { PAPER_READING_ARXIV_PDF_BASE: mockArxivBase });
});

after(async () => {
  delete globalThis.localStorage;
  setStoreApiBase('');
  if (server) await server.stop();
  if (mockArxivServer) await new Promise(resolve => mockArxivServer.close(resolve));
  if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('GET /api/storage/status and empty initial /api/storage/state', async () => {
  const statusRes = await fetch(`${server.baseUrl}/api/storage/status`);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.headers.get('cache-control'), 'no-store');
  const statusJson = await statusRes.json();
  assert.equal(statusJson.ok, true);
  assert.equal(statusJson.mode, 'dropbox-local');
  assert.equal(statusJson.dataDir, 'data');

  const stateRes = await fetch(`${server.baseUrl}/api/storage/state`);
  assert.equal(stateRes.status, 200);
  assert.deepEqual(await stateRes.json(), { empty: true });
});

test('PUT/GET /api/storage/state persists atomically and strips all API keys', async () => {
  const payload = emptyState();
  payload.papers.push(newPaper({ id: 'paper-surgical-1', title: 'Robotic Suturing Under Domain Shift', demo: false }));
  payload.settings.theme = 'dark';
  payload.settings.ai.enabled = true;
  payload.settings.ai.apiKey = 'fixture-legacy';
  payload.settings.ai.providers.anthropic.apiKey = 'fixture-anthropic';
  payload.settings.ai.providers.deepseek.apiKey = 'fixture-deepseek';
  payload.settings.ai.providers.openai.apiKey = 'fixture-openai';

  const putRes = await fetch(`${server.baseUrl}/api/storage/state`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(putRes.status, 200);
  const putJson = await putRes.json();
  assert.equal(putJson.ok, true);

  // Inspect raw state.json on disk to guarantee zero secret leakage into Dropbox folder.
  const rawDisk = await fs.readFile(path.join(apiDataDir, 'state.json'), 'utf8');
  assert.equal(rawDisk.includes('fixture-legacy'), false);
  assert.equal(rawDisk.includes('fixture-anthropic'), false);
  assert.equal(rawDisk.includes('fixture-deepseek'), false);
  assert.equal(rawDisk.includes('fixture-openai'), false);

  const getRes = await fetch(`${server.baseUrl}/api/storage/state`);
  assert.equal(getRes.status, 200);
  const saved = await getRes.json();
  assert.equal(saved.papers.length, 1);
  assert.equal(saved.papers[0].id, 'paper-surgical-1');
  assert.equal(saved.settings.theme, 'dark');
  assert.equal(saved.settings.ai.apiKey, '');
  assert.equal(saved.settings.ai.providers.anthropic.apiKey, '');
  assert.equal(saved.settings.ai.providers.deepseek.apiKey, '');
  assert.equal(saved.settings.ai.providers.openai.apiKey, '');

  // Reject non-object JSON or malformed JSON with 400.
  const badArrayRes = await fetch(`${server.baseUrl}/api/storage/state`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([1, 2, 3]),
  });
  assert.equal(badArrayRes.status, 400);

  const badSyntaxRes = await fetch(`${server.baseUrl}/api/storage/state`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: '{not-valid-json',
  });
  assert.equal(badSyntaxRes.status, 400);
  const oversized = await rawHttpRequest(server.port, 'PUT', '/api/storage/state', null, {
    'Content-Length': String(50 * 1024 * 1024 + 1),
  });
  assert.equal(oversized.status, 413);
  assert.equal(await fs.readFile(path.join(apiDataDir, 'state.json'), 'utf8'), rawDisk);
});

test('path traversal and invalid buckets/keys on /api/storage/files are blocked with 400', async () => {
  const forbiddenPaths = [
    '/api/storage/files',
    '/api/storage/files/',
    '/api/storage/files/pdf/',
    '/api/storage/files/unknown_bucket/paper-1',
    '/api/storage/files/pdf/..',
    '/api/storage/files/pdf/.',
    '/api/storage/files/pdf/%2e%2e',
    '/api/storage/files/pdf/..%2fstate.json',
    '/api/storage/files/pdf/../state.json',
    '/api/storage/files/pdf/../../etc/passwd',
    '/api/storage/files/pdf/foo..bar',
    '/api/storage/files/pdf/nested/key.pdf',
    '/api/storage/files/pdf/bad$char',
  ];

  for (const rawPath of forbiddenPaths) {
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const res = await rawHttpRequest(
        server.port,
        method,
        rawPath,
        method === 'PUT' ? Buffer.from('evil') : null,
      );
      assert.equal(res.status, 400, `Expected 400 for ${method} ${rawPath}, got ${res.status}`);
    }
  }

  // Direct static access to /data/* is also forbidden.
  for (const reqPath of ['/data/state.json', '/src/../data/state.json', '/%64ata/state.json']) {
    assert.equal((await rawHttpRequest(server.port, 'GET', reqPath)).status, 403);
  }
  const script = await fetch(`${server.baseUrl}/src/main.js`);
  assert.equal(script.status, 200);
  assert.equal(script.headers.get('cache-control'), 'no-store');
  assert.match(script.headers.get('content-type'), /javascript/);
});

test('files/pdf/... binary upload, read, delete and idempotent delete', async () => {
  const key = 'paper_bin-01.pdf';
  const missingBefore = await fetch(`${server.baseUrl}/api/storage/files/pdf/${key}`);
  assert.equal(missingBefore.status, 404);

  // Include all byte values 0x00..0xff after %PDF- header to verify true binary roundtrip.
  const allBytes = Buffer.alloc(256);
  for (let i = 0; i < 256; i++) allBytes[i] = i;
  const pdfPayload = Buffer.concat([Buffer.from('%PDF-1.7\n'), allBytes, Buffer.from('\n%%EOF\n')]);

  const putRes = await fetch(`${server.baseUrl}/api/storage/files/pdf/${key}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/pdf' },
    body: pdfPayload,
  });
  assert.equal(putRes.status, 200);
  const putInfo = await putRes.json();
  assert.equal(putInfo.ok, true);
  assert.equal(putInfo.size, pdfPayload.length);

  const getRes = await fetch(`${server.baseUrl}/api/storage/files/pdf/${key}`);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get('content-type'), 'application/pdf');
  const downloaded = Buffer.from(await getRes.arrayBuffer());
  assert.equal(Buffer.compare(downloaded, pdfPayload), 0);

  const delRes1 = await fetch(`${server.baseUrl}/api/storage/files/pdf/${key}`, { method: 'DELETE' });
  assert.equal(delRes1.status, 200);

  const missingAfter = await fetch(`${server.baseUrl}/api/storage/files/pdf/${key}`);
  assert.equal(missingAfter.status, 404);

  // Idempotent second DELETE still returns 200.
  const delRes2 = await fetch(`${server.baseUrl}/api/storage/files/pdf/${key}`, { method: 'DELETE' });
  assert.equal(delRes2.status, 200);
});

test('GET /api/arxiv/pdf validates arXiv IDs and verifies %PDF- header', async () => {
  const invalidIds = [
    '',
    '../../etc/passwd',
    '2301.123',
    '2301.123456',
    '2301.12345v',
    ' 2301.12345',
    '１２３４.１２３４５',
    'http://evil.example/x',
    'cs/12345',
    '2301.12345;rm -rf',
  ];
  for (const bad of invalidIds) {
    const res = await fetch(`${server.baseUrl}/api/arxiv/pdf?id=${encodeURIComponent(bad)}`);
    assert.equal(res.status, 400, `Expected 400 for invalid arXiv id "${bad}", got ${res.status}`);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error, 'invalid_arxiv_id');
  }

  const absent = await fetch(`${server.baseUrl}/api/arxiv/pdf?id=2301.98765`);
  assert.equal(absent.status, 404);
  assert.equal((await absent.json()).error, 'arxiv_not_found');

  // Valid modern arXiv ID with version
  const okModern = await fetch(`${server.baseUrl}/api/arxiv/pdf?id=2301.12345v2`);
  assert.equal(okModern.status, 200);
  assert.equal(okModern.headers.get('content-type'), 'application/pdf');
  const modernBuf = Buffer.from(await okModern.arrayBuffer());
  assert.equal(modernBuf.subarray(0, 5).toString('utf8'), '%PDF-');

  // Valid legacy subject-class arXiv ID
  const okLegacy = await fetch(`${server.baseUrl}/api/arxiv/pdf?id=${encodeURIComponent('cs-CV/0102034v1')}`);
  assert.equal(okLegacy.status, 200);
  assert.equal(Buffer.from(await okLegacy.arrayBuffer()).subarray(0, 5).toString('utf8'), '%PDF-');

  const cut = await fetch(server.baseUrl + '/api/arxiv/pdf?id=2501.00001');
  assert.equal(cut.status, 502);
  assert.equal((await cut.json()).error, 'truncated_pdf');

  // Non-PDF upstream payload (e.g. HTML error/challenge page) is rejected with JSON error
  const nonPdf = await fetch(`${server.baseUrl}/api/arxiv/pdf?id=2402.00001`);
  assert.equal(nonPdf.status, 502);
  const nonPdfBody = await nonPdf.json();
  assert.equal(nonPdfBody.ok, false);
  assert.equal(nonPdfBody.error, 'invalid_pdf_content');
});

test('store & db integration: Node graceful degradation, local key isolation, migration and reload', async () => {
  // 1. Graceful degradation when localStorage is undefined (Node test environment).
  delete globalThis.localStorage;
  setStoreApiBase('');
  assert.doesNotThrow(() => {
    store.load();
    const r = store.save();
    assert.equal(r.ok, true);
  });
  assert.equal(hasMeaningfulUserData(store.state), false);

  // 2. Spin up a clean second serve.py data directory to test browser -> dropbox-local migration.
  const migrateDir = path.join(tmpRoot, 'migrate-data');
  const srv2 = await startServeProcess(migrateDir);
  try {
    const ls = createMemoryStorage();
    globalThis.localStorage = ls;

    setStoreApiBase(srv2.baseUrl);
    await store.init();
    assert.equal(store.loadInfo.migratedToDropbox, false);
    assert.equal(store.state.papers[0].demo, true);
    assert.deepEqual(await (await fetch(`${srv2.baseUrl}/api/storage/state`)).json(), { empty: true });

    const legacyBrowserState = emptyState();
    legacyBrowserState.papers.push(newPaper({
      id: 'p-local-1',
      title: 'Endoscopic Scene Reconstruction',
      demo: false,
      hasPdf: true,
    }));
    legacyBrowserState.settings.ai.enabled = true;
    legacyBrowserState.settings.ai.provider = 'deepseek';
    legacyBrowserState.settings.ai.providers.deepseek.apiKey = 'fixture-local';
    ls.setItem(KEY_V2, JSON.stringify(legacyBrowserState));

    await store.init();

    assert.equal(store.storageMode, 'dropbox-local');
    assert.equal(store.loadInfo.migratedToDropbox, true);
    assert.equal(store.state.papers.some(p => p.id === 'p-local-1'), true);
    // In-memory state keeps local API key
    assert.equal(store.state.settings.ai.providers.deepseek.apiKey, 'fixture-local');
    // Local key vault holds the API key
    const savedVault = JSON.parse(ls.getItem(KEY_KEYS_V2));
    assert.equal(savedVault.deepseek.apiKey, 'fixture-local');
    assert.ok(!ls.getItem(KEY_V2).includes('fixture-local'));
    // Disk state.json in Dropbox directory has the migrated paper and ZERO API keys
    const migratedDisk = JSON.parse(await fs.readFile(path.join(migrateDir, 'state.json'), 'utf8'));
    assert.equal(migratedDisk.papers.some(p => p.id === 'p-local-1'), true);
    assert.equal(migratedDisk.settings.ai.providers.deepseek.apiKey, '');

    // 3. Debounced store.save() writes updated state to disk while keeping API key local-only.
    store.state.settings.research = '手术机器人视觉导航';
    store.save();
    await store.flush();
    const afterSaveDisk = JSON.parse(await fs.readFile(path.join(migrateDir, 'state.json'), 'utf8'));
    assert.equal(afterSaveDisk.settings.research, '手术机器人视觉导航');
    assert.equal(afterSaveDisk.settings.ai.providers.deepseek.apiKey, '');

    // 4. db.js file helpers read/write/delete directly against /api/storage/files/* in dropbox-local mode.
    const pdfBlob = new Blob([Buffer.from('%PDF-1.4\nmigrated-test\n%%EOF\n')], { type: 'application/pdf' });
    await dbPut('p-local-1', pdfBlob);
    const loadedBlob = await dbGet('p-local-1');
    assert.ok(loadedBlob);
    assert.equal(Buffer.from(await loadedBlob.arrayBuffer()).toString('utf8'), '%PDF-1.4\nmigrated-test\n%%EOF\n');

    await dbPutTranslation('p-local-1', { map: { p1: '第一段译文' }, meta: { model: 'deepseek-flash' } });
    const loadedTr = await dbGetTranslation('p-local-1');
    assert.deepEqual(loadedTr, { map: { p1: '第一段译文' }, meta: { model: 'deepseek-flash' } });

    await assert.rejects(dbDeletePaperFiles('p-local-1'), /HTTP 409/);
    assert.ok(await dbGet('p-local-1'));
    const deletionTag = await store.commit(s => { s.papers = []; });
    await assert.rejects(dbDeletePaperFiles('p-local-1', '"stale"'), /HTTP 412/);
    assert.ok(await dbGet('p-local-1'));
    await dbDeletePaperFiles('p-local-1', deletionTag);
    assert.equal(await dbGet('p-local-1'), undefined);
    assert.equal(await dbGetTranslation('p-local-1'), undefined);

    // 5. Simulate Dropbox syncing an updated state.json from another machine, then reloadFromLocalDir().
    const syncedFromLaptop = stripApiKeys(store.state);
    syncedFromLaptop.papers.push(newPaper({ id: 'p-laptop-2', title: 'Synced From Laptop', demo: false }));
    await fs.writeFile(path.join(migrateDir, 'state.json'), JSON.stringify(syncedFromLaptop, null, 2), 'utf8');

    const reloadRes = await store.reloadFromLocalDir();
    assert.equal(reloadRes.ok, true);
    assert.equal(store.state.papers.some(p => p.id === 'p-laptop-2'), true);
    // This machine's local API key is still preserved after reloading Dropbox state!
    assert.equal(store.state.settings.ai.providers.deepseek.apiKey, 'fixture-local');
  } finally {
    await srv2.stop();
  }
});

test('existing directory and independent browser library merge, while a legacy local key survives and can be cleared', async () => {
  const ls = globalThis.localStorage = createMemoryStorage();
  const directory = emptyState();
  directory.papers.push(newPaper({ id: 'from-directory' }));
  const result = await fetch(`${server.baseUrl}/api/storage/state`, {
    method: 'PUT', body: JSON.stringify(directory),
  });
  assert.equal(result.status, 200);
  const local = emptyState();
  local.settings.ai = { apiKey: 'fixture-local' };
  local.papers.push(newPaper({ id: 'browser-only' }));
  ls.setItem(KEY_V2, JSON.stringify(local));
  setStoreApiBase(server.baseUrl);
  await store.init();
  assert.equal(store.loadInfo.source, 'dropbox-local');
  assert.equal(store.state.papers[0].id, 'from-directory');
  assert.ok(store.state.papers.some(p => p.id === 'browser-only'));
  assert.equal(store.state.settings.ai.providers.anthropic.apiKey, 'fixture-local');
  assert.ok(!ls.getItem(KEY_V2).includes('fixture-local'));
  assert.equal(store.load().settings.ai.providers.anthropic.apiKey, 'fixture-local');

  store.state.settings.ai.providers.anthropic.apiKey = '';
  store.state.settings.research = 'pending update';
  assert.equal(store.save().ok, true);
  // A manual reload must wait for a pending debounced save.
  assert.equal((await store.reloadFromLocalDir()).ok, true);
  assert.equal(store.state.settings.research, 'pending update');
  assert.equal(store.state.settings.ai.providers.anthropic.apiKey, '');
  assert.equal(JSON.parse(ls.getItem(KEY_KEYS_V2)).anthropic.apiKey, '');
});

test('stale directory writes rebase local changes without replacing the new remote snapshot', async t => {
  globalThis.localStorage = createMemoryStorage();
  setStoreApiBase(server.baseUrl);
  await store.init();
  let failure;
  const unsubscribe = store.subscribe((event, error) => {
    if (event === 'save-failed') failure = error;
  });
  t.after(unsubscribe);
  const stateFile = path.join(apiDataDir, 'state.json');
  const updated = emptyState();
  updated.papers.push(newPaper({ id: 'remote-version' }));
  await fs.writeFile(stateFile, JSON.stringify(updated));
  store.state.settings.research = 'local change';
  store.save();
  await store.flush();
  assert.equal(store.syncStatus, 'synced');
  assert.equal(failure, undefined);
  const merged = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  assert.deepEqual(merged.papers, updated.papers);
  assert.equal(merged.settings.research, 'local change');
  assert.equal((await store.reloadFromLocalDir()).ok, true);
  assert.equal(store.lastSaveError, null);
  assert.equal(store.state.papers[0].id, 'remote-version');
});

test('a failed directory read never triggers migration or subsequent overwrite', async t => {
  const dir = path.join(tmpRoot, 'invalid-state');
  await fs.mkdir(dir);
  const stateFile = path.join(dir, 'state.json');
  await fs.writeFile(stateFile, '{invalid');
  const broken = await startServeProcess(dir);
  t.after(() => broken.stop());
  const ls = globalThis.localStorage = createMemoryStorage();
  const saved = emptyState();
  saved.papers.push(newPaper({ id: 'local-copy' }));
  ls.setItem(KEY_V2, JSON.stringify(saved));
  setStoreApiBase(broken.baseUrl);
  await store.init();
  assert.equal(store.state.papers[0].id, 'local-copy');
  assert.equal(store.syncStatus, 'error');
  assert.equal(store.save().ok, false);
  await store.flush();
  assert.equal(await fs.readFile(stateFile, 'utf8'), '{invalid');
});

test('static mode tolerates a full localStorage fallback and skips snapshots over 4 MiB', async () => {
  const ls = globalThis.localStorage = createMemoryStorage();
  setStoreApiBase(mockArxivBase); // No storage endpoints on the static test server.
  await store.init();
  assert.equal(store.storageMode, 'indexeddb');
  let snapshotAttempts = 0;
  const setItem = ls.setItem;
  ls.setItem = () => { throw new DOMException('storage full', 'QuotaExceededError'); };
  assert.equal(store.save().ok, true);
  ls.setItem = (key, value) => {
    if (key === KEY_V2) {
      snapshotAttempts++;
      throw new DOMException('storage full', 'QuotaExceededError');
    }
    setItem(key, value);
  };
  store.state.settings.ai.providers.deepseek.apiKey = 'fixture-saved';
  assert.equal(store.save().ok, true);
  assert.equal(snapshotAttempts, 1);
  assert.equal(JSON.parse(ls.getItem(KEY_KEYS_V2)).deepseek.apiKey, 'fixture-saved');
  store.state.events.push({ response: '文'.repeat(1500000) });
  assert.equal(store.save().ok, true);
  assert.equal(snapshotAttempts, 1);
  assert.equal(store.lastSaveError, null);
});
