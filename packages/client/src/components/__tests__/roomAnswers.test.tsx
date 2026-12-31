// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RoomAnswerHead, Session, SessionView } from '../../types';
import { ViewStack } from '../views/ViewStack';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let n = 0; // texts are cached per head: a new one for each test
let head: RoomAnswerHead;
let host: HTMLDivElement, root: Root;
const ok = (body: unknown = {}) => ({ ok: true, json: async () => body });
const fetchMock = vi.fn(async (url: string, _init?: RequestInit): Promise<unknown> => (url.includes('/text') ? ok({ markdown: 'Full **text**\n\n[go](ask:continue)' }) : ok()));
const sessions = [{ sessionId: 's1', overlordId: 'ovr-1', proposedName: 'Source', state: 'waiting' }, { sessionId: 's2', overlordId: 'ovr-2', proposedName: 'Other', state: 'waiting' }] as unknown as Session[];
beforeEach(() => {
  head = { surfaceId: `answer-2026123117000000${n}`, title: 'My answer', updatedAt: ++n, fromOverlordId: 'ovr-1', fromName: 'Old name' };
  localStorage.clear(); fetchMock.mockClear(); vi.stubGlobal('fetch', fetchMock);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const render = (props: Partial<React.ComponentProps<typeof ViewStack>> = {}) =>
  act(async () => root.render(<ViewStack views={undefined} overlordId="ovr-2" roomAnswers={[head]} roomCwd="/r" roomSessions={sessions} {...props} />));
const card = () => host.querySelector<HTMLElement>('[data-view-card]')!;
const click = (el: Element | null) => act(async () => { (el as HTMLElement).click(); });
const lastBody = () => JSON.parse(String(fetchMock.mock.calls.at(-1)![1]!.body));

it('reads the text only when unfolded, and names the source session', async () => {
  await render();
  expect(fetchMock).not.toHaveBeenCalled();
  await click(card().querySelector('[aria-expanded]'));
  expect(fetchMock.mock.calls[0][0]).toBe(`/api/views/${head.surfaceId}/text?cwd=%2Fr`);
  expect(card().querySelector('strong')?.textContent).toBe('text');
  expect(card().textContent).toContain('from Source');
  // Folded or not is shared by the room's sessions.
  await render({ overlordId: 'ovr-1' });
  expect(card().dataset.open).toBe('true');
});

it('the tag moves it to the session in view', async () => {
  await render();
  await click(card().querySelector('[data-pin-level="room"]'));
  expect(fetchMock.mock.calls[0][0]).toBe(`/api/views/${head.surfaceId}/move`);
  expect(lastBody()).toEqual({ overlordId: 'ovr-2', to: 'session', cwd: '/r' });
});

it('room view: back to its source, or a choice when that is gone', async () => {
  await render({ overlordId: undefined });
  await click(card().querySelector('[data-pin-level]'));
  expect(lastBody().overlordId).toBe('ovr-1');
  await render({ overlordId: undefined, roomSessions: [sessions[1]] });
  await click(card().querySelector('[data-pin-level]'));
  await click(document.querySelector('[role=menuitem]'));
  expect(lastBody().overlordId).toBe('ovr-2');
});

it('a session answer moves to the room', async () => {
  const view: SessionView = { surfaceId: head.surfaceId, component: 'Markdown', title: 'T', updatedAt: 1, source: 'push', data: { markdown: 'x' } };
  await render({ views: [view], roomAnswers: [] });
  await click(card().querySelector('[data-pin-level="session"]'));
  expect(lastBody()).toMatchObject({ overlordId: 'ovr-2', to: 'room' });
});

it('opens in a window from a folded card; a prompt link sends once; Esc closes', async () => {
  const onSend = vi.fn(() => true);
  const page = vi.fn();
  document.addEventListener('click', page);
  await render({ onSend });
  await click(card().querySelector('[data-expand]'));
  const dialog = document.querySelector('[role=dialog]')!;
  expect(dialog.textContent).toContain('Full text');
  expect(dialog.querySelector('[data-pin-level="room"]')).not.toBeNull();
  expect(card().dataset.open).toBe('false');
  page.mockClear();
  await click(dialog.querySelector('.askLink'));
  expect(onSend.mock.calls).toEqual([['continue']]);
  expect(page).not.toHaveBeenCalled();
  document.removeEventListener('click', page);
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
  expect(document.querySelector('[role=dialog]')).toBeNull();
});

it('a failed read can be tried again', async () => {
  fetchMock.mockResolvedValueOnce({ ok: false, status: 500 });
  await render();
  await click(card().querySelector('[aria-expanded]'));
  expect(card().textContent).toContain('Could not load');
  await click([...card().querySelectorAll('button')].find(b => b.textContent === 'Try again')!);
  expect(card().textContent).toContain('Full text');
});
