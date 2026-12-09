// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useSessionSwipe } from '../useSessionSwipe';
let host: HTMLDivElement, root: Root;
const navigate = vi.fn(), clicked = vi.fn();
function Probe() {
  const handlers = useSessionSwipe(navigate);
  return <div {...handlers}>
    <div role="dialog" aria-label="Session details"><p>Conversation</p><input /><pre>Wide code</pre></div>
    <button data-session-swipe-surface onClick={clicked}>Session row</button>
    <div role="menu"><span>Menu text</span></div>
  </div>;
}
function touch(target: Element, type: string, x: number, y: number) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, type === 'touchend' ? 'changedTouches' : 'touches', { value: [{ clientX: x, clientY: y }] });
  act(() => target.dispatchEvent(event));
  return event;
}
function swipe(target: Element) { touch(target, 'touchstart', 220, 100); touch(target, 'touchend', 100, 105); }
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  navigate.mockClear(); clicked.mockClear();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  act(() => root.render(<Probe />));
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
it('navigates from the conversation body and list rows, suppressing accidental row activation', () => {
  swipe(host.querySelector('p')!);
  expect(navigate).toHaveBeenCalledWith(1);
  swipe(host.querySelector('button')!);
  expect(navigate).toHaveBeenCalledTimes(2);
  act(() => host.querySelector('button')!.click());
  expect(clicked).not.toHaveBeenCalled();
});
it('leaves text entry, menus, code and vertical scrolling alone', () => {
  for (const selector of ['input', 'pre', '[role=menu] span']) swipe(host.querySelector(selector)!);
  const text = host.querySelector('p')!;
  touch(text, 'touchstart', 220, 100);
  touch(text, 'touchmove', 215, 140);
  touch(text, 'touchend', 100, 160);
  expect(navigate).not.toHaveBeenCalled();
});
it('preserves system gestures starting at the screen edge', () => {
  const text = host.querySelector('p')!;
  touch(text, 'touchstart', 5, 100);
  touch(text, 'touchend', 150, 105);
  expect(navigate).not.toHaveBeenCalled();
});

it('accepts a diagonal swipe even when its first movement leans slightly vertical', () => {
  const text = host.querySelector('p')!;
  touch(text, 'touchstart', 220, 100);
  touch(text, 'touchmove', 212, 113);
  const move = touch(text, 'touchmove', 180, 128);
  expect(move.defaultPrevented).toBe(true);
  touch(text, 'touchend', 140, 150);
  expect(navigate).toHaveBeenCalledWith(1);
});
it('keeps a clear vertical scroll native', () => {
  const text = host.querySelector('p')!;
  touch(text, 'touchstart', 220, 100);
  const move = touch(text, 'touchmove', 210, 145);
  expect(move.defaultPrevented).toBe(false);
  touch(text, 'touchend', 190, 230);
  expect(navigate).not.toHaveBeenCalled();
});
