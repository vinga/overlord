/** Reveal an expanded steps block inside the chat viewport, above its footer. */
export function revealExpanded(block: HTMLElement, viewport: HTMLElement, padding = 12): void {
  const bounds = block.getBoundingClientRect();
  const view = viewport.getBoundingClientRect();
  const top = view.top + padding, bottom = view.bottom - padding;
  let delta = 0;
  if (bounds.height > bottom - top || bounds.top < top) delta = bounds.top - top;
  else if (bounds.bottom > bottom) delta = bounds.bottom - bottom;
  if (delta !== 0) viewport.scrollTop = Math.max(0, viewport.scrollTop + delta);
}
