// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DetailsSheet } from '../DetailsSheet';

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const step = (id: string, text: string, extra: object = {}) =>
  ({ id: `grp-g-${id}`, url: '', title: text, kind: 'todo', text, owner: 'agent', group: 'g', groupTitle: 'start', ...extra });

it('lists a step group as one read-only view card that expands; manual TODOs keep their checkbox', async () => {
  const details = {
    sessionId: 's', overlordId: 'ovr-1', state: 'waiting', sessionType: 'embedded', startedAt: 1, cwd: '/repo', roomName: 'repo',
    pins: [step('1', '1 Read', { done: true }), step('2', '2 Claim', { skipped: true, note: 'already mine' }), step('3', '3 Plan'),
      { id: 'm', url: '', title: 'Mine', kind: 'todo', text: 'Mine' }],
    roomPins: [],
  };
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => details })));
  await act(async () => root.render(<DetailsSheet id="ovr-1" onClose={() => {}} />));
  // The group is a card of the sheet's Views section, not a TODO row.
  const group = host.querySelector<HTMLElement>('[data-view-card="steps:g"]')!;
  expect(group.textContent).toContain('start');
  expect(group.textContent).toContain('3 Plan · 2 of 3');
  expect(host.querySelectorAll('input[type=checkbox]')).toHaveLength(1);
  await act(async () => group.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
  expect(group.querySelector('ol')!.getAttribute('data-variant')).toBe('mobile');
  expect([...group.querySelectorAll('[data-step]')].map(r => r.getAttribute('data-state'))).toEqual(['done', 'skipped', 'next']);
  expect(group.textContent).toContain('already mine');
  expect(group.querySelector('input')).toBeNull();
});
