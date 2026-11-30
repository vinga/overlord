// @vitest-environment jsdom
import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useStickyUserMessage, type StickyUserMessage } from '../useStickyUserMessage';

// Bubble tops relative to the container's top edge (container top = 0).
let tops: number[] = [];
let seen: StickyUserMessage | null = null;
let host: HTMLDivElement, root: Root;

function Harness({ feedKey }: { feedKey: number }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const { sticky } = useStickyUserMessage({ containerRef: ref, feedKey, enabled: true });
  seen = sticky;
  return (
    <div ref={ref}>
      {tops.map((_, i) => <div key={i} data-user-msg={`m${i}`} data-user-text={`msg ${i}`} />)}
    </div>
  );
}

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const key = this.getAttribute('data-user-msg');
    const top = key ? tops[Number(key.slice(1))] : 0;
    return { top, bottom: top + 40, left: 0, right: 0, width: 0, height: 40, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function render(feedKey: number) {
  act(() => root.render(<Harness feedKey={feedKey} />));
}

it('pins the last message scrolled above the top edge', () => {
  tops = [-300, -120, 400];
  render(1);
  expect(seen?.key).toBe('m1');
});

it('hides the header while one of your bubbles sits right under it', () => {
  // A jump parked m1 just below the edge: the header would cover it and name m0.
  tops = [-300, 8, 400];
  render(2);
  expect(seen).toBeNull();
});

it('shows it again once that bubble is clear of the header', () => {
  tops = [-300, 120, 400];
  render(3);
  expect(seen?.key).toBe('m0');
});
