// ① 零常驻侧栏（Chromeless Shell）+ 贴边悬浮微胶囊坞（Arc Edge Micro-Dock）
// 废除 232px 常驻左栏，将 95%+ 画布归还内容；窄屏（<=720px）自动切换为底部居中微胶囊坞，零横向溢出与零 CLS。

import { icon } from './icons.js';
import { store } from '../state/store.js';
import { $, $$, html, render, toast } from './dom.js';
import { dueItems, openQuestions } from '../domain/review.js';
import { compactPaperTitle } from './reading-model.js';

let dockPopOpen = false;
let onOpenCmdPalette = null;

export function setSidebarCommandHook(fn) {
  onOpenCmdPalette = fn;
}

export function openMobileNav(open = true) {
  dockPopOpen = !!open;
  const pop = $('#dockPopover');
  const shade = $('#navShade');
  const toggle = $('#sideToggle');
  if (pop) pop.hidden = !dockPopOpen;
  if (shade) shade.hidden = !dockPopOpen;
  if (toggle) toggle.setAttribute('aria-expanded', String(dockPopOpen));
  document.body.classList.toggle('nav-drawer-open', dockPopOpen);
}

export function toggleSidebar() {
  if (document.body.classList.contains('route-read')) {
    window.dispatchEvent(new CustomEvent('v4:toggle-reader-sheet'));
    return;
  }
  openMobileNav(!dockPopOpen);
}

export function applySidebar() {
  // Chromeless V4 never shifts main#view width; keep attribute state synchronized cleanly.
  const toggle = $('#sideToggle');
  if (toggle && !document.body.classList.contains('route-read')) {
    toggle.setAttribute('aria-expanded', String(dockPopOpen));
  }
}

function mostRecentPaper() {
  const papers = store.state.papers || [];
  if (!papers.length) return null;
  if (store.state.current?.paperId) {
    const cur = papers.find(p => p.id === store.state.current.paperId);
    if (cur) return cur;
  }
  const opened = papers.filter(p => p.lastOpenedAt).sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt));
  return opened[0] || papers.find(p => !p.demo) || papers[0];
}

function currentRouteName() {
  const m = /\broute-(\S+)/.exec(document.body.className);
  return m ? m[1] : 'library';
}

export function initSidebar() {
  const navIcons = {
    library: 'kanban',
    dockReadBtn: 'book',
    knowledge: 'matrix',
    sideToggle: 'sidebar',
    importBtn: 'plus',
    settings: 'settings',
  };
  for (const [sel, glyph] of Object.entries(navIcons)) {
    const el = $('#' + sel) || $(`#sidebar [data-route="${sel}"]`);
    if (!el) continue;
    const slot = $('.icon', el);
    if (slot) render(slot, icon(glyph, 17));
  }

  $('#themeBtn').onclick = () => {
    const settings = store.state.settings;
    settings.theme = settings.theme === 'dark' ? 'light' : 'dark';
    document.body.dataset.theme = document.documentElement.dataset.theme = settings.theme;
    store.save();
    if (document.body.classList.contains('route-settings') && $('#setTheme')) {
      $('#setTheme').value = settings.theme;
    }
    updateSidebar(currentRouteName());
  };

  $('#dockReadBtn')?.addEventListener('click', () => {
    openMobileNav(false);
    const target = mostRecentPaper();
    if (target) {
      location.hash = '#/read/' + encodeURIComponent(target.id);
    } else {
      toast('当前还没有导入论文，可拖入本地 PDF 开始阅读');
      location.hash = '#/library';
    }
  });

  $('#dockCmdBtn')?.addEventListener('click', () => {
    openMobileNav(false);
    onOpenCmdPalette?.();
  });

  $('#sideToggle')?.addEventListener('click', () => toggleSidebar());
  $('#dockPopClose')?.addEventListener('click', () => openMobileNav(false));
  $('#navShade')?.addEventListener('click', () => openMobileNav(false));

  $('#dockPopover')?.addEventListener('click', e => {
    const openBtn = e.target.closest('[data-open]');
    if (openBtn) {
      openMobileNav(false);
      location.hash = '#/read/' + encodeURIComponent(openBtn.dataset.open);
      return;
    }
    if (e.target.closest('[data-dock-import]')) {
      openMobileNav(false);
      $('#fileInput')?.click();
      return;
    }
    if (e.target.closest('[data-dock-cmd]')) {
      openMobileNav(false);
      onOpenCmdPalette?.();
    }
  });

  document.addEventListener('click', e => {
    if (e.target.closest('[data-nav-open]') || e.target.closest('[data-nav-expand]')) {
      toggleSidebar();
      return;
    }
    if (dockPopOpen && !e.target.closest('#dockPopover, #sidebar')) {
      openMobileNav(false);
    }
  });

  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === '\\') {
      e.preventDefault();
      toggleSidebar();
      return;
    }
    if (e.key === 'Escape' && dockPopOpen && !$('#modal')?.open) {
      e.preventDefault();
      openMobileNav(false);
    }
  });

  applySidebar();
  updateSidebar();
}

export function updateSidebar(route = '', params = {}) {
  const s = store.state;
  const dark = s.settings.theme === 'dark';
  const theme = $('#themeBtn');
  if (theme) {
    theme.title = dark ? '切换至浅色模式' : '切换至深色模式';
    theme.setAttribute('aria-label', theme.title);
    const slot = $('.icon', theme) || theme;
    render(slot, icon(dark ? 'sun' : 'moon', 17));
  }

  const countEl = $('#paperCount');
  if (countEl) {
    countEl.textContent = String(s.papers.length);
    countEl.hidden = s.papers.length === 0;
  }

  const due = dueItems(s.knowledge).length;
  const openQ = openQuestions(s).length;
  const urgentCount = due + openQ;
  const dueEl = $('#dueCount');
  if (dueEl) {
    if (urgentCount > 0) {
      dueEl.textContent = String(urgentCount);
      dueEl.classList.add('due');
      dueEl.title = `${openQ ? openQ + ' 个待解疑问' : ''}${openQ && due ? ' · ' : ''}${due ? due + ' 条到期复习' : ''}`;
      dueEl.hidden = false;
    } else {
      dueEl.textContent = '0';
      dueEl.classList.remove('due');
      dueEl.hidden = true;
    }
  }

  $$('#sidebar [data-route]').forEach(el => {
    const r = el.dataset.route;
    const isActive = r === route
      || (r === 'library' && (route === 'home' || route === 'review'));
    el.classList.toggle('active', isActive);
    if (isActive) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });

  const recent = s.papers
    .slice()
    .sort((a, b) => (b.lastOpenedAt || b.createdAt || '').localeCompare(a.lastOpenedAt || a.createdAt || ''))
    .slice(0, 7);

  const recentHost = $('#recentPapers');
  if (recentHost) {
    render(recentHost, recent.length
      ? recent.map(p => {
        const page = p.hasPdf && p.readerPos?.page ? `P.${String(p.readerPos.page).padStart(2, '0')}` : '';
        const active = route === 'read' && params.id === p.id;
        const reading = p.status === 'reading';
        return html`<button type="button" class="recent-paper ${active ? 'active' : ''} ${reading ? 'is-reading' : ''}" data-open="${p.id}" title="${p.title}${page ? ' · 当前 ' + page : ''}">
          <i class="recent-dot" aria-hidden="true"></i>
          <span class="recent-title">${compactPaperTitle(p.title, 28)}</span>
          ${page ? html`<span class="recent-page">${page}</span>` : ''}
        </button>`;
      })
      : html`<div class="recent-empty">拖入本地 PDF 文献后在此一键秒切</div>`);
  }

  const status = $('#saveStatus');
  const pill = $('#saveStatusLink');
  if (status) {
    if (store.lastSaveError) {
      status.textContent = '保存失败，请导出备份';
      status.className = 'sr-only error';
      if (pill) {
        pill.classList.add('error');
        pill.classList.remove('syncing');
        pill.title = '保存异常，点击检查存储与导出备份';
      }
    } else {
      const remote = store.storageMode === 'dropbox-local';
      const syncing = store.syncStatus === 'syncing';
      const msg = syncing
        ? (remote ? '正在同步本地目录…' : '正在保存…')
        : (remote ? '本地目录已同步' : '浏览器本地存储');
      status.textContent = msg;
      status.className = 'sr-only';
      if (pill) {
        pill.classList.remove('error');
        pill.classList.toggle('syncing', syncing);
        pill.title = `设置与数据备份（${msg}）`;
      }
    }
  }
}
