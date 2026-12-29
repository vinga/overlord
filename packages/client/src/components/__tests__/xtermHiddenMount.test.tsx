// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

const term = vi.hoisted(() => ({ cols: 80, rows: 24, reset: vi.fn() }));
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    get cols() { return term.cols; }
    get rows() { return term.rows; }
    reset = term.reset;
    loadAddon() {} open() {} blur() {} focus() {} write() {} dispose() {}
    onData() { return { dispose() {} }; }
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() { term.cols = 170; term.rows = 45; } } }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class { onContextLoss() {} dispose() {} } }));

import { XtermTerminal } from '../XtermTerminal';

let width = 0;
let observed: () => void = () => {};
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function mount() {
  term.cols = 80; term.rows = 24; term.reset.mockClear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { observed = cb; } observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => width);
  const register = vi.fn(() => () => {});
  const onResize = vi.fn();
  const root = createRoot(document.createElement('div'));
  act(() => root.render(<XtermTerminal sessionId="s" onInput={vi.fn()} onResize={onResize} registerOutputHandler={register} />));
  return { register, onResize, root, sizes: () => register.mock.calls.map(c => (c as unknown[]).slice(2)) };
}

it('a terminal mounted in a hidden tab sends no size until it is shown', () => {
  width = 0;
  const { root, onResize, sizes } = mount();
  expect(sizes()).toEqual([[undefined, undefined]]);
  expect(onResize).not.toHaveBeenCalled();

  width = 900;
  act(() => observed());
  expect(sizes()).toEqual([[undefined, undefined], [170, 45]]);
  expect(term.reset).toHaveBeenCalledTimes(1);
  act(() => observed());
  expect(sizes()).toHaveLength(2); // later resizes do not replay again
  act(() => root.unmount());
});

it('a visible terminal asks for its real size at once', () => {
  width = 900;
  const { root, sizes } = mount();
  act(() => observed());
  expect(sizes()).toEqual([[170, 45]]);
  expect(term.reset).not.toHaveBeenCalled();
  act(() => root.unmount());
});
