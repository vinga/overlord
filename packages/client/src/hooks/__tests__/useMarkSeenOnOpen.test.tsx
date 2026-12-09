// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useMarkSeenOnOpen } from '../useMarkSeenOnOpen';
import type { Room, Session } from '../../types';
let host: HTMLDivElement, root: Root;
let visibility: DocumentVisibilityState = 'visible';
let fetchMock: ReturnType<typeof vi.fn>;
const session = (id: string, state: 'working' | 'waiting', lastMessage = 'Reply'): Session => ({
  sessionId: id, overlordId: `ovr-${id}`, state, sessionType: 'embedded', lastMessage,
} as Session);
function Probe({ sessions, selected = 'ovr-one', auto = true }: { sessions: Session[]; selected?: string; auto?: boolean }) {
  useMarkSeenOnOpen([{ id: 'room', sessions } as Room], selected, { autoReadVisible: auto });
  return <div role="dialog" aria-label="Session details"><span>Conversation</span></div>;
}
const render = (sessions: Session[], auto = true, selected = 'ovr-one') => act(() => root.render(<Probe sessions={sessions} auto={auto} selected={selected} />));
const dwell = () => act(() => vi.advanceTimersByTime(300));
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  fetchMock = vi.fn(async () => ({ ok: true })); vi.stubGlobal('fetch', fetchMock);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
it('marks a completed phone turn read without another touch, even if speech UI takes window focus', () => {
  vi.mocked(document.hasFocus).mockReturnValue(false);
  render([session('one', 'working')]);
  render([session('one', 'waiting')]);
  expect(fetchMock).not.toHaveBeenCalled(); dwell();
  expect(fetchMock).toHaveBeenCalledWith('/api/sessions/one/review', expect.objectContaining({ body: JSON.stringify({ review: 'read' }) }));
});
it('keeps hidden phone replies unread and marks them after returning', () => {
  visibility = 'hidden'; render([session('one', 'waiting')]); dwell();
  expect(fetchMock).not.toHaveBeenCalled();
  act(() => { visibility = 'visible'; document.dispatchEvent(new Event('visibilitychange')); });
  dwell(); expect(fetchMock).toHaveBeenCalledOnce();
});
it('cancels a pending read when swiping away and does not mark the old session', () => {
  render([session('one', 'waiting'), session('two', 'waiting')]);
  act(() => vi.advanceTimersByTime(200));
  render([session('one', 'waiting'), session('two', 'waiting')], true, 'ovr-two'); dwell();
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls[0][0]).toBe('/api/sessions/two/review');
});
it('marks each new completed message in the open conversation but deduplicates snapshots', () => {
  render([session('one', 'waiting', 'First')]); dwell();
  render([session('one', 'waiting', 'First')]); dwell();
  expect(fetchMock).toHaveBeenCalledOnce();
  render([session('one', 'waiting', 'Second')]); dwell();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
it('recognizes opening a desktop session whose snapshot arrives later', () => {
  render([], false);
  render([session('one', 'waiting')], false);
  expect(fetchMock).toHaveBeenCalledOnce();
});
it('preserves desktop interaction requirements when a turn finishes in the open session', () => {
  render([session('one', 'working')], false);
  render([session('one', 'waiting')], false); dwell();
  expect(fetchMock).not.toHaveBeenCalled();
  act(() => host.querySelector('span')!.dispatchEvent(new Event('pointerdown', { bubbles: true })));
  dwell(); expect(fetchMock).toHaveBeenCalledOnce();
});
