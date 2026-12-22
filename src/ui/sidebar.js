import { icon } from './icons.js';
import { store } from '../state/store.js';
import { $, $$, html, render } from './dom.js';
import { dueItems } from '../domain/review.js';

export function initSidebar() {
  for (const [sel, glyph] of Object.entries({ home: 'home', library: 'library', knowledge: 'layers', settings: 'settings', importBtn: 'plus' })) {
    const el = $('#' + sel) || $('[data-route="' + sel + '"]');
    el.title = $('span:nth-child(2)', el).textContent;
    el.setAttribute('aria-label', el.title);
    render($('.icon', el), icon(glyph, 19));
  }
  render($('#sideToggle'), icon('book', 23));
  $('#themeBtn').onclick = () => {
    const settings = store.state.settings;
    settings.theme = settings.theme === 'dark' ? 'light' : 'dark';
    document.body.dataset.theme = document.documentElement.dataset.theme = settings.theme;
    store.save();
    if (document.body.classList.contains('route-settings')) $('#setTheme').value = settings.theme;
  };
  const rail = matchMedia('(max-width: 960px)');
  const syncToggle = () => { $('#sideToggle').disabled = rail.matches || document.body.classList.contains('route-library'); };
  rail.addEventListener('change', syncToggle);
  syncToggle();
  $('#sideToggle').onclick = () => {
    store.state.layout.sidebarCollapsed = !store.state.layout.sidebarCollapsed;
    store.save();
    applySidebar();
  };
  $('#recentPapers').addEventListener('click', e => {
    const b = e.target.closest('[data-open]');
    if (b) location.hash = '#/read/' + b.dataset.open;
  });
  applySidebar();
  updateSidebar();
}

export function applySidebar() {
  document.body.classList.toggle('sidebar-collapsed', !!store.state.layout.sidebarCollapsed);
}

export function updateSidebar(route = '', params = {}) {
  const s = store.state;
  $('#sideToggle').disabled = route === 'library' || matchMedia('(max-width: 960px)').matches;
  const dark = s.settings.theme === 'dark';
  const theme = $('#themeBtn');
  theme.title = dark ? '切换至浅色' : '切换至深色';
  theme.setAttribute('aria-label', theme.title);
  render(theme, html`${icon(dark ? 'sun' : 'moon')}<span>${dark ? '浅色模式' : '深色模式'}</span>`);
  $('#paperCount').textContent = s.papers.length;
  const due = dueItems(s.knowledge).length;
  const dueEl = $('#dueCount');
  dueEl.textContent = due;
  dueEl.classList.toggle('due', due > 0);
  dueEl.hidden = due === 0;
  $$('[data-route]').forEach(a => a.classList.toggle('active', a.dataset.route === route));
  const recent = route === 'library' || route === 'read' ? [] : s.papers.filter(p => p.lastOpenedAt).sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt)).slice(0, 6);
  render($('#recentPapers'), recent.length
    ? recent.map(p => html`<button class="recent-paper ${route === 'read' && params.id === p.id ? 'active' : ''}" data-open="${p.id}" title="${p.title}">${icon('file', 15)}<span class="truncate">${p.title}</span></button>`)
    : html`<div class="hint" style="padding:0 10px">还没有打开过论文</div>`);
  const status = $('#saveStatus');
  if (store.lastSaveError) { status.textContent = '保存失败，请导出备份'; status.className = 'error'; }
  else {
    const remote = store.storageMode === 'dropbox-local';
    status.textContent = store.syncStatus === 'syncing' ? (remote ? '待写入本地目录' : '正在保存')
      : (remote ? '本地目录已同步' : '仅在浏览器中保存');
    status.className = '';
  }
}
