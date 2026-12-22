import { icon } from './icons.js';
import { store } from '../state/store.js';
import { $, $$, html, render } from './dom.js';
import { dueItems, openQuestions } from '../domain/review.js';
import { compactPaperTitle } from './reading-model.js';

const mobileMedia = matchMedia('(max-width: 899.98px)');
let lastDrawerTrigger = null;

function sidebarFocusables() {
  const sidebar = $('#sidebar');
  if (!sidebar) return [];
  return $$('a[href], button:not(:disabled), [tabindex]:not([tabindex="-1"])', sidebar)
    .filter(el => !el.hidden && el.offsetParent !== null);
}

export function syncNavAccessibility() {
  const sidebar = $('#sidebar');
  const view = $('#view');
  const toasts = $('#toasts');
  if (!sidebar || !view) return;
  const isReader = document.body.classList.contains('route-read');
  if (isReader) {
    sidebar.inert = true;
    sidebar.setAttribute('aria-hidden', 'true');
    view.inert = false;
    if (toasts) toasts.inert = false;
    return;
  }
  sidebar.removeAttribute('aria-hidden');
  if (mobileMedia.matches) {
    const open = document.body.classList.contains('nav-drawer-open');
    sidebar.inert = !open;
    view.inert = open;
    if (toasts) toasts.inert = open;
  } else {
    sidebar.inert = false;
    view.inert = false;
    if (toasts) toasts.inert = false;
  }
}

export function openMobileNav(open = true, opts = {}) {
  const wasOpen = document.body.classList.contains('nav-drawer-open');
  const sidebar = $('#sidebar');
  const focusWasInSidebar = !!(sidebar && sidebar.contains(document.activeElement));
  if (open && !wasOpen) {
    lastDrawerTrigger = opts.trigger
      || (document.activeElement instanceof HTMLElement && !sidebar?.contains(document.activeElement) ? document.activeElement : null);
  }
  document.body.classList.toggle('nav-drawer-open', !!open);
  const shade = $('#navShade');
  if (shade) shade.hidden = !open;
  syncNavAccessibility();
  if (open && mobileMedia.matches && !document.body.classList.contains('route-read')) {
    const first = $('#sideToggle', sidebar) || sidebarFocusables()[0];
    first?.focus?.({ preventScroll: true });
  } else if (!open && wasOpen && (opts.restoreFocus || focusWasInSidebar)) {
    const target = (lastDrawerTrigger?.isConnected && !lastDrawerTrigger.closest('[inert]') ? lastDrawerTrigger : null)
      || $('[data-nav-open]');
    lastDrawerTrigger = null;
    target?.focus?.({ preventScroll: true });
  }
}

export function toggleSidebar() {
  if (mobileMedia.matches) {
    const opening = !document.body.classList.contains('nav-drawer-open');
    openMobileNav(opening, { restoreFocus: !opening });
    return;
  }
  store.state.layout.sidebarCollapsed = !store.state.layout.sidebarCollapsed;
  store.save();
  applySidebar();
}

export function initSidebar() {
  render($('#brandMark'), icon('book', 14));
  render($('#sideToggle'), icon('sidebar', 16));
  const navIcons = { home: 'home', library: 'bookshelf', knowledge: 'layers', settings: 'settings', importBtn: 'plus' };
  for (const [sel, glyph] of Object.entries(navIcons)) {
    const el = $('#' + sel) || $('[data-route="' + sel + '"]');
    if (!el) continue;
    const labelEl = $('.nav-label', el);
    const label = labelEl ? labelEl.textContent.trim() : el.getAttribute('aria-label') || sel;
    el.title = el.title || label;
    el.setAttribute('aria-label', label);
    const iconSlot = $('.icon', el);
    if (iconSlot) render(iconSlot, icon(glyph, 16));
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

  $('#sideToggle').onclick = () => toggleSidebar();
  $('#navShade')?.addEventListener('click', () => openMobileNav(false, { restoreFocus: true }));

  mobileMedia.addEventListener('change', () => {
    if (!mobileMedia.matches) openMobileNav(false);
    applySidebar();
    syncNavAccessibility();
  });

  // Close mobile drawer when selecting a nav link; delegate expand/open buttons anywhere in #view
  $('#sidebar').addEventListener('click', e => {
    if (e.target.closest('a[href]') && mobileMedia.matches) openMobileNav(false);
  });

  $('#recentPapers').addEventListener('click', e => {
    const b = e.target.closest('[data-open]');
    if (!b) return;
    if (mobileMedia.matches) openMobileNav(false);
    location.hash = '#/read/' + encodeURIComponent(b.dataset.open);
  });

  document.addEventListener('click', e => {
    const openBtn = e.target.closest('[data-nav-open]');
    if (openBtn) {
      openMobileNav(true, { trigger: openBtn });
    } else if (e.target.closest('[data-nav-expand]')) {
      store.state.layout.sidebarCollapsed = false;
      store.save();
      applySidebar();
    }
  });

  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === '\\') {
      if (document.body.classList.contains('route-read')) return;
      e.preventDefault();
      toggleSidebar();
      return;
    }
    if (mobileMedia.matches && document.body.classList.contains('nav-drawer-open') && !$('#modal')?.open) {
      if (e.key === 'Escape') {
        e.preventDefault();
        openMobileNav(false, { restoreFocus: true });
        return;
      }
      if (e.key === 'Tab') {
        const items = sidebarFocusables();
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        const activeEl = document.activeElement;
        if (e.shiftKey) {
          if (activeEl === first || !$('#sidebar')?.contains(activeEl)) {
            e.preventDefault();
            last.focus();
          }
        } else if (activeEl === last || !$('#sidebar')?.contains(activeEl)) {
          e.preventDefault();
          first.focus();
        }
      }
    }
  });

  applySidebar();
  updateSidebar();
}

function currentRouteName() {
  const m = /\broute-(\S+)/.exec(document.body.className);
  return m ? m[1] : 'home';
}

export function applySidebar() {
  const collapsed = !!store.state.layout.sidebarCollapsed;
  document.body.classList.toggle('sidebar-collapsed', collapsed);
  const toggle = $('#sideToggle');
  if (toggle) {
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.title = collapsed ? '展开侧边栏 (Ctrl+\\)' : '收起侧边栏 (Ctrl+\\)';
  }
  syncNavAccessibility();
}

export function updateSidebar(route = '', params = {}) {
  const s = store.state;
  const dark = s.settings.theme === 'dark';
  const theme = $('#themeBtn');
  if (theme) {
    theme.title = dark ? '切换至浅色模式' : '切换至深色模式';
    theme.setAttribute('aria-label', theme.title);
    render(theme, icon(dark ? 'sun' : 'moon', 16));
  }

  $('#paperCount').textContent = s.papers.length;

  const due = dueItems(s.knowledge).length;
  const openQ = openQuestions(s).length;
  const urgentCount = due + openQ;
  const totalKnowledgeNotes = s.notes.length + s.knowledge.length;
  const dueEl = $('#dueCount');
  if (urgentCount > 0) {
    dueEl.textContent = urgentCount;
    dueEl.classList.add('due');
    dueEl.title = `${openQ ? openQ + ' 个待解疑问' : ''}${openQ && due ? ' · ' : ''}${due ? due + ' 条到期复习' : ''}`;
    dueEl.hidden = false;
  } else if (totalKnowledgeNotes > 0) {
    dueEl.textContent = totalKnowledgeNotes;
    dueEl.classList.remove('due');
    dueEl.title = `共 ${totalKnowledgeNotes} 条批注与知识条目`;
    dueEl.hidden = false;
  } else {
    dueEl.textContent = '0';
    dueEl.classList.remove('due');
    dueEl.hidden = true;
  }

  $$('[data-route]').forEach(a => {
    const isActive = a.dataset.route === route || (route === 'review' && a.dataset.route === 'library');
    a.classList.toggle('active', isActive);
    if (isActive) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });

  // Always keep identical recent papers list across all top-level workspaces (zero layout shift!)
  const recent = s.papers
    .filter(p => p.lastOpenedAt)
    .sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt))
    .slice(0, 5);

  render($('#recentPapers'), recent.length
    ? recent.map(p => {
      const page = p.hasPdf && p.readerPos?.page ? `P.${p.readerPos.page}` : '';
      const active = route === 'read' && params.id === p.id;
      const reading = p.status === 'reading';
      return html`<button type="button" class="recent-paper ${active ? 'active' : ''} ${reading ? 'is-reading' : ''}" data-open="${p.id}" title="${p.title}${page ? ' · 当前 ' + page : ''}">
        <i class="recent-dot" aria-hidden="true"></i>
        <span class="recent-title">${compactPaperTitle(p.title, 24)}</span>
        ${page ? html`<span class="recent-page">${page}</span>` : ''}
      </button>`;
    })
    : html`<div class="recent-empty">打开论文后在此快速续读</div>`);

  const status = $('#saveStatus');
  const pill = $('#saveStatusLink');
  if (store.lastSaveError) {
    status.textContent = '保存失败，请导出备份';
    status.className = 'error';
    if (pill) pill.className = 'save-pill error';
  } else {
    const remote = store.storageMode === 'dropbox-local';
    const syncing = store.syncStatus === 'syncing';
    status.textContent = syncing
      ? (remote ? '正在同步本地目录…' : '正在保存…')
      : (remote ? '本地目录已同步' : '浏览器本地存储');
    status.className = '';
    if (pill) pill.className = 'save-pill' + (syncing ? ' syncing' : '');
  }
  syncNavAccessibility();
}
