import { html } from './dom.js';

const paths = {
  book: 'M3 4c4-1 6 0 9 2 3-2 5-3 9-2v15c-4-1-6 0-9 2-3-2-5-3-9-2zM12 6v15',
  library: 'M3 4v16M7 4v16M11 7v13M15 4l6 15',
  home: 'M3 10l9-7 9 7v10H3zM10 20v-7h4v7',
  layers: 'M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
  panel: 'M4 3.5h16q1.5 0 1.5 1.5v14q0 1.5-1.5 1.5H4q-1.5 0-1.5-1.5V5q0-1.5 1.5-1.5zM15 4v16',
  settings: 'M4 7h3m4 0h9M4 17h9m4 0h3M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  plus: 'M5 12h14M12 5v14', minus: 'M5 12h14',
  sun: 'M16 12a4 4 0 1 0-8 0 4 4 0 1 0 8 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  moon: 'M20.8 14A9 9 0 0 1 10 3.2 9 9 0 1 0 20.8 14Z',
  search: 'M17 10a7 7 0 1 0-14 0 7 7 0 1 0 14 0M15 15l6 6',
  bookmark: 'M6 3h12v18l-6-4-6 4z',
  back: 'M20 12H4m7-7-7 7 7 7', forward: 'M4 12h16m-7-7 7 7-7 7',
  prev: 'M15 6l-6 6 6 6', next: 'M9 6l6 6-6 6',
  list: 'M4 5h1m4 0h11M4 12h1m4 0h11M4 19h1m4 0h11',
  cards: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  more: 'M5 12h.1m6.9 0h.1m6.9 0h.1',
  focus: 'M4 9V4h5m6 0h5v5m0 6v5h-5M9 20H4v-5',
  close: 'M6 6l12 12M6 18 18 6',
  pen: 'M15 5l4 4M4 20l4-1L21 6l-3-3L5 16z',
  trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  note: 'M13 4H4v16h16v-9M10 14l1-4 8-8 3 3-8 8z',
  highlight: 'M5 13 16 2l6 6-11 11zM7 15l-4 4h4l2-2M3 22h12',
  time: 'M21 12a9 9 0 1 0-18 0 9 9 0 0 0 18 0M12 7v5l3 2',
  file: 'M5 3h10l4 4v14H5zM14 3v5h5M9 12h6M9 16h4',
  fit: 'M3 5v14M21 5v14M6 12h12m-3-3 3 3-3 3M9 9l-3 3 3 3',
};

export function icon(name, size = 18) {
  return html`<svg class="glyph" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${name === 'more' ? 3.5 : 1.8}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}
