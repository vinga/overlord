// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HeaderTooltip } from '../HeaderTooltip';
import { HeaderMenu } from '../Office';

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) })));
  container = document.createElement('div'); container.style.overflow = 'hidden'; document.body.append(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('header overlays', () => {
  it('portals only the API badge tooltip outside the clipped header and dismisses it with Escape', () => {
    act(() => root.render(<><HeaderTooltip text="Claude billing: API (pay-as-you-go)">API</HeaderTooltip><span data-tooltip="Existing tooltip">Other</span></>));
    const anchor = container.querySelector<HTMLSpanElement>('span[tabindex="0"]')!;
    act(() => { anchor.focus(); });
    const tooltip = document.querySelector('[role="tooltip"]')!;
    expect(tooltip.textContent).toBe('Claude billing: API (pay-as-you-go)');
    expect(tooltip.parentElement).toBe(document.body);
    expect(container.contains(tooltip)).toBe(false);
    expect(anchor.getAttribute('aria-describedby')).toBe(tooltip.id);
    expect(container.querySelector('[data-tooltip="Existing tooltip"]')).not.toBeNull();
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });
  it('clamps the badge tooltip inside the viewport', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement) {
      return this.getAttribute('role') === 'tooltip'
        ? { x: 0, y: 0, top: 0, left: 0, right: 280, bottom: 25, width: 280, height: 25, toJSON() {} }
        : { x: 0, y: 60, top: 60, left: 0, right: 25, bottom: 80, width: 25, height: 20, toJSON() {} };
    });
    act(() => root.render(<HeaderTooltip text="Billing">API</HeaderTooltip>));
    act(() => container.querySelector<HTMLSpanElement>('span[tabindex="0"]')!.focus());
    const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]')!;
    expect(tooltip.style.left).toBe('8px');
    expect(tooltip.style.top).toBe('87px');
  });
  it('keeps the app menu outside the header, closes on Escape and returns focus', async () => {
    await act(async () => root.render(<HeaderMenu onSettings={() => {}} />));
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Menu"]')!;
    act(() => button.click());
    expect(document.querySelector('[role="menu"]')?.parentElement).toBe(document.body);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(button);
  });
});
