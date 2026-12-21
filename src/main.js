// Bootstrap: initialize storage (Dropbox local dir or IndexedDB), apply settings, route between views.
import { store } from './state/store.js';
import { closeStaleSessions } from './domain/session.js';
import { $, toast } from './ui/dom.js';
import { initSidebar, updateSidebar, applySidebar } from './ui/sidebar.js';
import { initImport } from './ui/import.js';
import * as home from './ui/home.js';
import * as library from './ui/library.js';
import * as reader from './ui/reader.js';
import * as review from './ui/review.js';
import * as knowledge from './ui/knowledge.js';
import * as settings from './ui/settings.js';

const views = { home, library, read: reader, review, knowledge, settings };
let active = null;

export function applySettings() {
  const s = store.state;
  document.documentElement.dataset.theme = s.settings.theme || 'light';
  document.body.dataset.theme = document.documentElement.dataset.theme;
  document.body.dataset.font = s.settings.fontSize || 'medium';
}

function parseHash() {
  const h = (location.hash || '#/home').replace(/^#\/?/, '');
  const [name, id] = h.split('/');
  return { name: views[name] ? name : 'home', params: { id: id ? decodeURIComponent(id) : null } };
}

async function route() {
  const { name, params } = parseHash();
  if (active && active.mod.destroy) { try { await active.mod.destroy(); } catch (err) { console.error(err); } }
  const container = $('#view');
  container.innerHTML = '';
  document.body.className = document.body.className.replace(/\broute-\S+/g, '').trim();
  document.body.classList.add('route-' + name);
  document.body.classList.remove('reader-focus');
  const mod = views[name];
  active = { name, mod };
  try {
    await mod.show(container, params);
  } catch (err) {
    console.error(err);
    container.innerHTML = '<div class="page"><div class="danger-banner">页面渲染出错：' + (err && err.message ? String(err.message).replace(/</g, '&lt;') : '未知错误') + '</div></div>';
  }
  updateSidebar(name, params);
  if (name !== 'read') container.scrollTop = 0;
}

async function boot() {
  await store.init();
  applySettings();
  initSidebar();
  initImport();
  if (store.lastSaveError) {
    toast(`存储初始化失败（${store.lastSaveError.message}）。请检查数据后刷新，修改前请先导出备份。`, { type: 'error' });
  }
  store.subscribe(type => {
    if (type === 'save-failed') {
      const err = store.lastSaveError;
      const msg = store.storageMode === 'dropbox-local'
        ? '本地目录同步保存失败' + (err && err.message ? `（${err.message}）` : '') + '。请检查 serve.py 是否仍在运行，或到设置页导出备份。'
        : '浏览器存储失败' + (err && err.name === 'QuotaExceededError' ? '：空间不足' : '') + '。本次修改没有保存，请到设置页导出备份。';
      toast(msg, { type: 'error' });
    }
    if (type === 'reload') {
      applySettings();
      applySidebar();
      route();
      return;
    }
    if (type !== 'sync') {
      updateSidebar(active ? active.name : '', parseHash().params);
    }
  });
  if (!store.lastSaveError && closeStaleSessions(store.state)) store.save();
  if (store.loadInfo.migratedFromV1) toast('已从旧版本迁移你的论文、笔记和记录。旧数据保留未动。', { type: 'ok', sticky: true });
  if (store.loadInfo.migratedToDropbox) toast('已将浏览器中的论文与阅读记录迁移到本地目录。', { type: 'ok', sticky: true });
  if (store.loadInfo.corrupt) toast('本机缓存无法读取，请检查论文和笔记是否完整。', { type: 'error' });
  if (!location.hash) history.replaceState(null, '', '#/home');
  window.addEventListener('hashchange', route);
  await route();
}

boot();
