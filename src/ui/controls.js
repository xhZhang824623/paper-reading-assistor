import { html } from './dom.js';
import { icon } from './icons.js';

export function queryInput(id, label, value = '', shortcut = '') {
  return html`<label class="query-input">${icon('search')}
    <input type="search" id="${id}" placeholder="${label}" value="${value}" aria-label="${label}" autocomplete="off">
    ${shortcut ? html`<kbd>${shortcut}</kbd>` : ''}
  </label>`;
}

export function facets(labels, totals, current, label) {
  return html`<div class="facets" role="group" aria-label="${label}">${Object.entries(labels).map(([key, name]) =>
    html`<button type="button" data-facet="${key}" aria-pressed="${String(current === key)}">${name}<small>${totals[key]}</small></button>`)}</div>`;
}

export function selectInput(id, label, options, value) {
  return html`<select id="${id}" title="${label}" aria-label="${label}">${Object.entries(options).map(([key,name]) =>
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
