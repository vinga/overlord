// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { revealExpanded } from '../revealExpanded';
function box(top: number, bottom: number, scroll = 0): HTMLElement {
  const el = document.createElement('div');
  el.getBoundingClientRect = () => ({ top, bottom, height: bottom - top } as DOMRect);
  el.scrollTop = scroll;
  return el;
}
it('brings a small expanded block fully above the footer', () => {
  const viewport = box(100, 500, 200);
  revealExpanded(box(430, 570), viewport);
  expect(viewport.scrollTop).toBe(282);
});
it('shows the beginning of an expansion that is taller than the viewport', () => {
  const viewport = box(100, 500, 200);
  revealExpanded(box(430, 1100), viewport);
  expect(viewport.scrollTop).toBe(518);
});
it('does not move an expansion that is already fully visible', () => {
  const viewport = box(100, 500, 200);
  revealExpanded(box(150, 350), viewport);
  expect(viewport.scrollTop).toBe(200);
});
it('uses the shrunken conversation viewport when the composer grows', () => {
  const viewport = box(100, 300, 200);
  revealExpanded(box(200, 340), viewport);
  expect(viewport.scrollTop).toBe(252);
});
