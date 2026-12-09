// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UpdateSettings, readUpdateSeconds, readAutoUpdates } from '../UpdateSettings';
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  host = document.createElement('div'); document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount()); host.remove(); localStorage.clear(); vi.unstubAllGlobals();
});
it('saves a custom interval on this device and restores it after reopening', () => {
  const save = vi.fn(), close = vi.fn();
  expect(readUpdateSeconds()).toBe(2);
  act(() => root.render(<UpdateSettings seconds={2} autoUpdates={false} onSave={save} onClose={close} />));
  const input = host.querySelector<HTMLInputElement>('input[type=number]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '30');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(save).toHaveBeenCalledWith(30, false, 'auto');
  expect(close).toHaveBeenCalledOnce();
  expect(readUpdateSeconds()).toBe(30);
});
it('does not save an invalid interval or a cancelled edit', () => {
  const save = vi.fn(), close = vi.fn();
  act(() => root.render(<UpdateSettings seconds={2} autoUpdates={false} onSave={save} onClose={close} />));
  const input = host.querySelector<HTMLInputElement>('input[type=number]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '0');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
  act(() => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(save).not.toHaveBeenCalled();
  act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(close).toHaveBeenCalledOnce();
  expect(readUpdateSeconds()).toBe(2);
});

it('defaults to Auto and remembers choosing it', () => {
  expect(readAutoUpdates()).toBe(true);
  act(() => root.render(<UpdateSettings seconds={2} autoUpdates={false} onSave={vi.fn()} onClose={vi.fn()} />));
  act(() => host.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
  act(() => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(readAutoUpdates()).toBe(true);
});

it('offers a network override when automatic detection is unavailable', () => {
  const save = vi.fn();
  act(() => root.render(<UpdateSettings seconds={2} autoUpdates onSave={save} onClose={vi.fn()} />));
  expect(host.textContent).toContain('Connection type unavailable');
  expect(host.textContent).toContain('every 10s');
  act(() => {
    const select = host.querySelector('select')!;
    select.value = 'wifi'; select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(host.textContent).toContain('every 2s');
  act(() => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(save).toHaveBeenCalledWith(2, true, 'wifi');
});
