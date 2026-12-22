import { html } from './dom.js';

const paths = {
  book: 'M4 5.5A2.5 2.5 0 0 1 6.5 3H19v16H6.5A2.5 2.5 0 0 0 4 21.5V5.5ZM4 19.5A2.5 2.5 0 0 1 6.5 17H19M8.5 7.5h6M8.5 11h4',
  library: 'M4 5h16M4 10h16M4 15h10M4 20h10M18 14v7m-3.5-3.5h7',
  bookshelf: 'M4 4v16M8.5 4v16M13 6v14M16.5 4.5l4 15',
  home: 'M3.5 10.5 12 3.5l8.5 7v9a1 1 0 0 1-1 1h-5v-6h-5v6h-5a1 1 0 0 1-1-1z',
  layers: 'M12 3 2.5 7.8 12 12.6l9.5-4.8L12 3ZM2.5 12.2 12 17l9.5-4.8M2.5 16.6 12 21.4l9.5-4.8',
  sidebar: 'M4 4h16a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 20 20H4a1.5 1.5 0 0 1-1.5-1.5v-13A1.5 1.5 0 0 1 4 4Zm5 0v16',
  menu: 'M4 7h16M4 12h16M4 17h16',
  panel: 'M4 4h16a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 20 20H4a1.5 1.5 0 0 1-1.5-1.5v-13A1.5 1.5 0 0 1 4 4Zm11 0v16',
  settings: 'M4 7h3m4 0h9M4 17h9m4 0h3M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  plus: 'M5 12h14M12 5v14',
  minus: 'M5 12h14',
  sun: 'M16 12a4 4 0 1 0-8 0 4 4 0 1 0 8 0M12 2.5v2m0 15v2M2.5 12h2m15 0h2M5.3 5.3l1.4 1.4m10.6 10.6 1.4 1.4M5.3 18.7l1.4-1.4m10.6-10.6 1.4-1.4',
  moon: 'M20.4 14.2A8.5 8.5 0 0 1 9.8 3.6a8.5 8.5 0 1 0 10.6 10.6Z',
  search: 'M16.5 10.5a6 6 0 1 0-12 0 6 6 0 1 0 12 0M15 15l5.5 5.5',
  bookmark: 'M6 3.5h12v17l-6-4-6 4z',
  back: 'M19 12H5m6-6-6 6 6 6',
  forward: 'M5 12h14m-6-6 6 6-6 6',
  prev: 'M14.5 6.5 9 12l5.5 5.5',
  next: 'M9.5 6.5 15 12l-5.5 5.5',
  list: 'M4 6h16M4 12h16M4 18h16',
  cards: 'M4 4h6.5v6.5H4zM13.5 4H20v6.5h-6.5zM4 13.5h6.5V20H4zM13.5 13.5H20V20h-6.5z',
  more: 'M5.5 12h.01M12 12h.01M18.5 12h.01',
  focus: 'M4 9V4h5m6 0h5v5m0 6v5h-5M9 20H4v-5',
  close: 'M6.5 6.5l11 11M6.5 17.5l11-11',
  pen: 'M15 5l4 4M4 20l4-1L20.5 6.5l-3-3L5 16z',
  trash: 'M4 6.5h16M9.5 6.5V4h5v2.5M6.5 6.5l.8 13.5h9.4l.8-13.5M10 10.5v6m4-6v6',
  note: 'M13 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8M10 14l1-3.5 7.5-7.5 2.5 2.5L13.5 13z',
  highlight: 'M5 13.5 15.5 3l5.5 5.5L10.5 19H5v-5.5ZM3.5 21h14',
  question: 'M9.5 9a2.5 2.5 0 1 1 3.8 2.1c-.9.6-1.3 1.1-1.3 2.2v.4M12 17.2h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  review: 'M9 12.5l2 2 4.5-4.5M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z',
  copy: 'M9 9h10v11H9zM5 15H4V4h10v1',
  spark: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z',
  upload: 'M12 15V4m0 0-4 4m4-4 4 4M4 16.5v2A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5v-2',
  time: 'M21 12a9 9 0 1 0-18 0 9 9 0 0 0 18 0M12 7v5l3 2',
  file: 'M6 3.5h8.5L19 8v12.5H6zM14 3.5V8h4.5M9 12.5h6M9 16h4',
  fit: 'M3.5 5v14M20.5 5v14M7 12h10m-2.5-2.5L17 12l-2.5 2.5M9.5 9.5 7 12l2.5 2.5',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  external: 'M14 4h6v6M10 14 20 4M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6',
};

export function icon(name, size = 17) {
  const path = paths[name] || paths.file;
  return html`<svg class="glyph" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${name === 'more' ? 3 : 1.75}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
}
