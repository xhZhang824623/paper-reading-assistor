import { html } from './dom.js';
import { icon } from './icons.js';

export function queryInput(id, label, value = '', shortcut = '') {
  return html`<label class="query-input">${icon('search', 15)}
    <input type="search" id="${id}" placeholder="${label}" value="${value}" aria-label="${label}" autocomplete="off">
    ${shortcut ? html`<kbd>${shortcut}</kbd>` : ''}
  </label>`;
}

export function mobileNavButton() {
  return html`<button type="button" class="icon-btn mobile-nav-btn" data-nav-open title="打开导航侧栏" aria-label="打开导航菜单">${icon('menu', 18)}</button>`;
}

export function sidebarExpandButton() {
  return html`<button type="button" class="icon-btn rail-expand-btn" data-nav-expand title="展开侧边栏 (Ctrl+\\)" aria-label="展开侧边栏">${icon('sidebar', 17)}</button>`;
}

export function facets(labels, totals, current, label) {
  return html`<div class="facets" role="group" aria-label="${label}">${Object.entries(labels).map(([key, name]) =>
    html`<button type="button" data-facet="${key}" aria-pressed="${String(current === key)}"><span>${name}</span>${totals && totals[key] !== undefined ? html`<small>${totals[key]}</small>` : ''}</button>`)}</div>`;
}

export function selectInput(id, label, options, value) {
  return html`<select id="${id}" title="${label}" aria-label="${label}">${Object.entries(options).map(([key, name]) =>
    html`<option value="${key}" ${value === key ? 'selected' : ''}>${name}</option>`)}</select>`;
}

export function listeners() {
  const controller = new AbortController();
  return {
    on(target, event, fn, options = {}) {
      target.addEventListener(event, fn, { ...options, signal: controller.signal });
    },
    dispose() { controller.abort(); },
  };
}
