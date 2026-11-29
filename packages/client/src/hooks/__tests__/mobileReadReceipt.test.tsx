// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useOfficeData } from '../useOfficeData';
import { useMarkSeenOnOpen } from '../useMarkSeenOnOpen';
import { useSessionSwipe } from '../../mobile/useSessionSwipe';
import { statusOf } from '../../mobile/groupSessions';
import type { Room } from '../../types';
const NO_ROOMS: Room[] = [];
class Socket {
  static OPEN = 1;
  static last: Socket;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send = vi.fn(); close = vi.fn();
  constructor() { Socket.last = this; }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(data: object) { this.onmessage?.({ data: JSON.stringify(data) }); }
}
function Probe() {
  const [selected, select] = useState('ovr-first');
  const { snapshot, confirmRead } = useOfficeData(undefined, { lite: true, focusOvrId: selected, minIntervalMs: 30000 });
  const rooms = snapshot?.rooms ?? NO_ROOMS;
  useMarkSeenOnOpen(rooms, selected, { autoReadVisible: true, onMarkedRead: confirmRead });
  const swipe = useSessionSwipe(() => select('ovr-second'));
  const session = rooms[0]?.sessions.find(s => s.overlordId === selected);
  return <div {...swipe}><p>{session ? statusOf(session) : 'loading'}</p></div>;
}
it('marks a swiped-to completed conversation visibly read after POST success, without another WS update or touch', async () => {
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); vi.stubGlobal('WebSocket', Socket);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  let finishPost!: (value: { ok: boolean }) => void;
  const fetchMock = vi.fn(() => new Promise(resolve => { finishPost = resolve; }));
  vi.stubGlobal('fetch', fetchMock);
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  const touch = (type: string, x: number) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, type === 'touchend' ? 'changedTouches' : 'touches', { value: [{ clientX: x, clientY: 100 }] });
    act(() => host.querySelector('p')!.dispatchEvent(event));
  };
  try {
    act(() => root.render(<Probe />));
    act(() => { Socket.last.open(); Socket.last.receive({ type: 'snapshot', lite: true, settings: {}, rooms: [{ id: 'r', sessions: [
      { sessionId: 'first', overlordId: 'ovr-first', state: 'waiting', sessionType: 'embedded', review: 'read' },
      { sessionId: 'second', overlordId: 'ovr-second', state: 'waiting', sessionType: 'embedded', lastMessage: 'Completed reply' },
    ] }] }); });
    expect(host.textContent).toBe('idle');
    touch('touchstart', 220); touch('touchend', 100);
    expect(host.textContent).toBe('unread');
    act(() => vi.advanceTimersByTime(300));
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/second/review', expect.anything());
    await act(async () => { finishPost({ ok: true }); });
    expect(host.textContent).toBe('idle');
    // The server's next throttled snapshot has deliberately not been delivered.
    act(() => vi.advanceTimersByTime(30000));
    expect(host.textContent).toBe('idle'); expect(fetchMock).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  }
});
