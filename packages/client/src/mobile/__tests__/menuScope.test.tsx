// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppMenu } from '../AppMenu';
import { Conversation } from '../Conversation';
import type { Room, Session } from '../../types';
import type { MobileSessionRow } from '../groupSessions';

vi.mock('../Composer', () => ({ Composer: () => null }));
vi.mock('../NotesSheet', () => ({ NotesSheet: () => null,
  useNotesFilled: () => [{ session: false, room: false, global: false }, () => {}] }));
vi.mock('../DetailsSheet', () => ({ DetailsSheet: () => null }));
let host: HTMLDivElement, root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ muted: false }) }));
  vi.stubGlobal('fetch', fetchMock);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
it('keeps application preferences together and mutes all agents rather than a session', async () => {
  const close = vi.fn(), updates = vi.fn();
  await act(async () => root.render(<AppMenu onClose={close} onUpdates={updates} autoUpdates updateSeconds={2} rooms={[]} onNewSession={() => {}} />));
  expect(fetchMock).toHaveBeenCalledWith('/api/speech/agent-muted');
  const menu = host.querySelector('[role=menu]')!;
  expect(menu.getAttribute('aria-label')).toBe('Application settings');
  expect(menu.textContent).toContain('Update frequency');
  expect(menu.textContent).toContain('All sessions');
  expect(menu.textContent).not.toContain('Archive session');
  expect(menu.querySelector('a')?.getAttribute('href')).toBe('/?desktop=1');
  const mute = menu.querySelector<HTMLButtonElement>('[role=menuitemcheckbox]')!;
  await act(async () => mute.click());
  expect(fetchMock).toHaveBeenCalledWith('/api/settings', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ agentSpeechMuted: true }) }));
  expect(mute.getAttribute('aria-checked')).toBe('true');
  expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/sessions/'))).toBe(false);
  act(() => Array.from(menu.querySelectorAll<HTMLButtonElement>('[role=menuitem]')).find(button => button.textContent?.includes('Update frequency'))!.click());
  expect(updates).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledOnce();
});
it('keeps the lower menu specific to the open conversation, with the star directly in the header', async () => {
  const app = vi.fn();
  const row = { id: 'ovr-one', roomCwd: '/project', name: 'Current conversation', roomName: 'Project', status: 'idle', session: {
    sessionId: 'one', overlordId: 'ovr-one', pid: 1, startedAt: 0, cwd: '/project', lastActivity: '2026-11-29T00:00:00Z', color: '#fff', subagents: [], state: 'waiting', review: 'read', activityFeed: [], sessionType: 'embedded',
  } as Session } as MobileSessionRow;
  await act(async () => root.render(<Conversation row={row} loading={false} connected sendMessage={() => true}
    onBack={() => {}} onAppMenu={app} />));
  expect(host.querySelector('header h1')?.textContent).toBe('Current conversation');
  const star = host.querySelector<HTMLButtonElement>('header [aria-label="Star session"]')!;
  expect(star).not.toBeNull();
  await act(async () => star.click());
  expect(star.getAttribute('aria-pressed')).toBe('true');
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="Application menu"]')!.click());
  expect(app).toHaveBeenCalledOnce();
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="Session actions"]')!.click());
  const menu = host.querySelector('[role=menu]')!;
  expect(menu.getAttribute('aria-label')).toBe('Session actions');
  expect(menu.textContent).toContain('Notes'); expect(menu.textContent).toContain('Details');
  expect(menu.textContent).toContain('Archive session');
  expect(menu.textContent).not.toContain('New session');
  expect(menu.textContent).not.toContain('Update frequency');
  expect(menu.textContent).not.toContain('Desktop view');
  expect(menu.textContent).not.toContain('agents’ voice');
  expect(menu.querySelector('[aria-label="Star session"]')).toBeNull();
  expect(menu.querySelector('[aria-label="Remove star"]')).toBeNull();
  expect(fetchMock).toHaveBeenCalledWith('/api/sessions/one/star', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ starred: true }) }));
});

it('starts a global new session in the active room', async () => {
  const room = { id: 'r', name: 'Project', cwd: '/project', sessions: [] } as Room;
  const create = vi.fn(), close = vi.fn();
  await act(async () => root.render(<AppMenu onClose={close} onUpdates={() => {}} autoUpdates updateSeconds={2}
    rooms={[room]} activeRoom={room} onNewSession={create} />));
  const button = Array.from(host.querySelectorAll<HTMLButtonElement>('[role=menuitem]')).find(b => b.textContent?.includes('New session'))!;
  expect(button.textContent).toContain('Room: Project');
  act(() => button.click());
  expect(create).toHaveBeenCalledWith(room); expect(close).toHaveBeenCalledOnce();
});
it('offers a room picker when creating from the list without an active conversation', async () => {
  const room = { id: 'r', name: 'Project', cwd: '/project', sessions: [] } as Room;
  const create = vi.fn();
  await act(async () => root.render(<AppMenu onClose={() => {}} onUpdates={() => {}} autoUpdates updateSeconds={2}
    rooms={[room]} onNewSession={create} />));
  act(() => Array.from(host.querySelectorAll<HTMLButtonElement>('[role=menuitem]')).find(b => b.textContent?.includes('New session'))!.click());
  expect(create).not.toHaveBeenCalled();
  expect(host.querySelector('[aria-label="New session room"]')).not.toBeNull();
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="New session in Project"]')!.click());
  expect(create).toHaveBeenCalledWith(room);
});

it('rolls the header star back if saving fails', async () => {
  const { SessionStarButton } = await import('../SessionStarButton');
  const confirmed = vi.fn();
  fetchMock.mockResolvedValueOnce({ ok: false });
  await act(async () => root.render(<SessionStarButton sessionId="one" starred={false} onConfirmed={confirmed} />));
  const button = host.querySelector<HTMLButtonElement>('[aria-label="Star session"]')!;
  await act(async () => button.click());
  expect(button.getAttribute('aria-pressed')).toBe('false');
  expect(button.title).toContain('Could not save');
  expect(confirmed).not.toHaveBeenCalled();
});
