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

const base = { sessionId: 's', overlordId: 'ovr-1', state: 'waiting', sessionType: 'embedded', startedAt: 1, cwd: '/repo', roomName: 'repo', pins: [], roomPins: [] };
const decisions = {
  surfaceId: 'decisions', component: 'Decisions', title: 'Decisions', attention: true, updatedAt: Date.now(), source: 'push',
  data: { items: [{ id: '1', question: 'Deploy?', options: [{ key: 'a', label: 'yes' }, { key: 'b', label: 'wait' }] }] },
};

it('shows the session views in the sheet; a decision click sends the prompt and closes it', async () => {
  const sent: string[] = [];
  const onClose = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (String(url).startsWith('/api/views/action')
    ? new Response(JSON.stringify({ ok: true, action: { userMessage: 'Decision 1 ("Deploy?"): b — wait' } }))
    : { ok: true, json: async () => ({ ...base, views: [decisions] }) })));
  await act(async () => root.render(<DetailsSheet id="ovr-1" onClose={onClose} onSend={(t) => { sent.push(t); return true; }} />));
  const card = host.querySelector<HTMLElement>('[data-view-card="decisions"]')!;
  expect(card.textContent).toContain('1 waiting');
  await act(async () => card.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
  await act(async () => card.querySelector<HTMLButtonElement>('[data-option="b"]')!.click());
  expect(sent).toEqual(['Decision 1 ("Deploy?"): b — wait']);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('has no views section without views', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => base })));
  await act(async () => root.render(<DetailsSheet id="ovr-1" onClose={() => {}} />));
  expect(host.querySelector('[data-view-stack]')).toBeNull();
});
