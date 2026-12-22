// 02f7ed0 stored a pixel offset without viewport dimensions. Reconstruct its
// column width and the original page stack at the current viewport. Fixed
// zoom is independent of viewport width. A stored v4 fraction always wins.
export function legacyFraction(pos, pages, layout, viewport, side = false) {
  if (Number.isFinite(pos.fraction)) return pos.fraction;
  if (!(pos.scrollTop > 0) || !Number.isFinite(pos.scrollTop) || !pages[pos.page - 1]) return;
  const { width, height, scrollbar = 0 } = viewport;
  const sidebar = layout.sidebarCollapsed ? 56 : 224;
  const assistant = layout.assistantVisible === false ? 28
    : width <= 960 ? 0 : Math.max(320, Math.min(760, layout.assistantWidth || 440)) + 6;
  const available = Math.max(320, width - sidebar - assistant - scrollbar - 32 - (side ? 12 : 0));
  const maxWidth = Math.max(...pages.map(p => p.width), 1);
  const scale = typeof pos.zoom === 'number' ? pos.zoom :
    Math.min(2.5, Math.max(.4, available / (maxWidth * (side ? 2 : 1))));
  const pageHeight = page => Math.floor(page.height * scale);
  let top = 16;
  for (let i = 0; i < pos.page - 1; i++) top += pageHeight(pages[i]) + 14;
  const offset = pos.scrollTop + (height - 44) * .4 - top;
  const h = pageHeight(pages[pos.page - 1]);
  // A different screen can make this offset refer to a different page.
  // Fall back to the known page when the reconstructed geometry is impossible.
  if (h > 0 && offset >= -7 && offset <= h + 7) return Math.max(0,Math.min(1,offset/h));
}
