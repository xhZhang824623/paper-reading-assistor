// Bootstrap: initialize storage (Dropbox local dir or IndexedDB), apply settings, mount V4 PiP & ⌘K Command Hub, route between views.
import { store } from './state/store.js';
import { closeStaleSessions } from './domain/session.js';
import { $, toast } from './ui/dom.js';
import { initSidebar, updateSidebar, applySidebar, openMobileNav, setSidebarCommandHook } from './ui/sidebar.js';
import { initImport } from './ui/import.js';
import { reconcilePendingReviewDrafts, hasUnprotectedReviewDrafts, flushAllActiveReviewEditors } from './ui/review-draft.js';
import {
  initPipLayer,
  renderPipLayer,
  flushAllPipDrafts,
  hasUnconfirmedPipNoteDrafts,
  reconcilePendingPipNoteDrafts,
} from './ui/pip-cards.js';
import { initCommandPalette, openCommandPalette } from './ui/command-palette.js';
import * as home from './ui/home.js';
import * as library from './ui/library.js';
import * as reader from './ui/reader.js';
import * as review from './ui/review.js';
import * as knowledge from './ui/knowledge.js';
import * as settings from './ui/settings.js';

const views = { home, library, read: reader, review, knowledge, settings };
let active = null;
let routeSeq = 0;

export function applySettings() {
  const s = store.state;
  document.documentElement.dataset.theme = s.settings.theme || 'light';
  document.body.dataset.theme = document.documentElement.dataset.theme;
  document.body.dataset.font = s.settings.fontSize || 'medium';
}

function parseHash() {
  const h = (location.hash || '#/library').replace(/^#\/?/, '');
  const parts = h.split('/');
  const [name, id, sub, target] = parts;
  return {
    name: views[name] ? name : 'library',
    params: {
      id: id ? decodeURIComponent(id) : null,
      sub: sub ? decodeURIComponent(sub) : null,
      target: target ? decodeURIComponent(target) : null,
    },
  };
}

async function route() {
  const seq = ++routeSeq;
  const { name, params } = parseHash();
  flushAllPipDrafts();
  flushAllActiveReviewEditors();
  openMobileNav(false);
  const prev = active;
  active = null;
  if (prev && prev.mod.destroy) {
    try { await prev.mod.destroy(); } catch (err) { console.error(err); }
  }
  if (seq !== routeSeq) return;
  const container = $('#view');
  container.onclick = container.ondblclick = container.onchange = container.oninput = container.onkeydown = container.onkeyup = container.onsubmit = null;
  container.innerHTML = '';
  document.body.className = document.body.className.replace(/\broute-\S+/g, '').trim();
  document.body.classList.add('route-' + name);
  document.body.classList.remove('reader-focus');
  const mod = views[name];
  active = { name, mod, seq };
  updateSidebar(name, params);
  try {
    await mod.show(container, params);
  } catch (err) {
    if (seq !== routeSeq) return;
    console.error(err);
    container.innerHTML = '<div class="page"><div class="danger-banner">页面渲染出错：' + (err && err.message ? String(err.message).replace(/</g, '&lt;') : '未知错误') + '</div></div>';
  }
  if (seq !== routeSeq) return;
  updateSidebar(name, params);
  renderPipLayer();
  if (name !== 'read' && name !== 'library' && name !== 'home') container.scrollTop = 0;
}

async function boot() {
  await store.init();
  if (!store.lastSaveError) {
    try { await reconcilePendingReviewDrafts(store); } catch (err) { console.error(err); }
    try { await reconcilePendingPipNoteDrafts(store); } catch (err) { console.error(err); }
  }
  applySettings();
  setSidebarCommandHook(() => openCommandPalette());
  initSidebar();
  initImport();
  initPipLayer({
    onJumpToAnchor: card => reader.jumpActiveReaderToCard(card),
    onOpenSplit: (paperId, page) => {
      if (document.body.classList.contains('route-read')) {
        reader.triggerActiveSplitView(paperId, page);
      } else {
        window.__v4PendingSplit = { paperId, page };
        location.hash = '#/read/' + encodeURIComponent(store.state.current?.paperId || paperId);
      }
    },
    onNotesMutated: () => reader.refreshActiveReaderMarks(),
    getPdfForPaper: paperId => reader.getActivePdfIfMatches(paperId),
    onDismissOccludingSheet: () => reader.dismissActiveSheetsForPip?.(),
  });
  initCommandPalette({
    onTriggerPipCrop: () => reader.triggerActivePipCropMode(),
    onTriggerSplit: (paperId, page) => reader.triggerActiveSplitView(paperId, page),
  });

  if (store.lastSaveError) {
    toast(`存储初始化失败（${store.lastSaveError.message}）。请检查数据后刷新，修改前请先导出备份。`, { type: 'error' });
  }
  if (store.loadInfo.firstLegacy && !store.lastSaveError) {
    toast('刷新前请在每个旧页分别导出 JSON，另存 PDF。在设置中逐份「找回旧页批注」。', { sticky: true, type: 'legacy' });
  }
  if (store.state.syncConflicts?.some(x => x.source === 'legacy-v3' && !x.restoredId)) {
    toast('旧版记录有差异，请到设置核对、恢复笔记或导出冲突记录。', { sticky: true, type: 'legacy' });
  }
  const fileConflict = () => toast('文件冲突：已保留目录版本。本机副本可在设置中选择“导出上次未确认的操作”找回。', { sticky: true });
  if (store.loadInfo.fileConflict) fileConflict();
  let legacyAlert;
  store.subscribe(type => {
    if (type === 'legacy-failed' || type === 'legacy-conflict') {
      if (!legacyAlert?.isConnected) legacyAlert = toast(type === 'legacy-failed'
        ? '部分旧页批注未确认保存。刷新前请在每个旧页分别导出 JSON。'
        : '发现旧页的不同版本。先分别导出旧页 JSON，再到新版设置核对冲突。', { sticky: true, type: 'legacy' });
    }
    if (type === 'file-conflict') fileConflict();
    if (type === 'save-failed') {
      toast('保存或同步未完成，请保留页面并检查设置中的存储状态。', { type: 'error' });
    }
    if (type === 'conflict') {
      toast('发现并发修改，已保留两个版本。请在设置中导出冲突记录。', { sticky: true });
    }
    if (type === 'reload') {
      if (!store.lastSaveError) {
        reconcilePendingReviewDrafts(store).catch(err => console.error(err));
        reconcilePendingPipNoteDrafts(store).catch(err => console.error(err));
      }
      applySettings();
      applySidebar();
      route();
      return;
    }
    const parsed = parseHash();
    updateSidebar(active ? active.name : parsed.name, parsed.params);
  });
  if (!store.lastSaveError && closeStaleSessions(store.state)) store.save();
  if (store.loadInfo.migratedFromV1) toast('已从旧版本迁移你的论文、笔记和记录。旧数据保留未动。', { type: 'ok', sticky: true });
  if (store.loadInfo.migratedToDropbox) toast('已将浏览器中的论文与阅读记录迁移到本地目录。', { type: 'ok', sticky: true });
  if (store.loadInfo.corrupt) toast('本机缓存无法读取，请检查论文和笔记是否完整。', { type: 'error' });
  if (!location.hash) history.replaceState(null, '', '#/library');
  window.addEventListener('hashchange', route);
  window.addEventListener('beforeunload', e => {
    flushAllPipDrafts();
    flushAllActiveReviewEditors();
    if (hasUnprotectedReviewDrafts() || hasUnconfirmedPipNoteDrafts()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  await route();
}

boot();
