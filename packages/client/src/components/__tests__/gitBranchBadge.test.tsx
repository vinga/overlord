// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GitBranchBadge } from '../GitBranchBadge';

let container: HTMLDivElement;
let root: Root;
const badge = () => container.querySelector<HTMLElement>('[role="button"]')!;
const card = () => document.querySelector('[role="dialog"]');
const mouse = (el: Element, type: string) => act(() => {
  el.dispatchEvent(new MouseEvent(type, { bubbles: true, relatedTarget: document.body }));
});
const advance = async (ms: number) => {
  await act(async () => { vi.advanceTimersByTime(ms); });
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({
    branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0,
    base: null, baseAhead: 0, baseBehind: 0, staged: [], modified: [],
    untracked: [], conflicted: [], stashCount: 0, lastCommit: null,
    branchCommits: [], modifiedCount: 0, addedCount: 0, entries: [],
  }) })));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(<GitBranchBadge branch="main" cwd="/project" />));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('opens on sustained hover and stays open while entering the card', async () => {
  mouse(badge(), 'mouseover');
  await advance(299);
  expect(card()).toBeNull();
  await advance(1);
  expect(card()?.textContent).toContain('Working tree clean');
  mouse(badge(), 'mouseout');
  await advance(100);
  mouse(card()!, 'mouseover');
  await advance(300);
  expect(card()).not.toBeNull();
  mouse(card()!, 'mouseout');
  await advance(180);
  expect(card()).toBeNull();
});

it('pins on click, survives pointer exit and closes with Escape or outside click', async () => {
  mouse(badge(), 'mouseover');
  await advance(300);
  act(() => badge().click());
  mouse(badge(), 'mouseout');
  await advance(500);
  expect(card()).not.toBeNull();
  act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(card()).toBeNull();
  await act(async () => badge().click());
  expect(card()).not.toBeNull();
  mouse(document.body, 'mousedown');
  expect(card()).toBeNull();
});

it('does not fetch for a passing hover and supports keyboard activation', async () => {
  mouse(badge(), 'mouseover');
  await advance(100);
  mouse(badge(), 'mouseout');
  await advance(500);
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => {
    badge().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  expect(card()).not.toBeNull();
  act(() => badge().click());
  expect(card()).toBeNull();
});
