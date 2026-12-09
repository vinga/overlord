import { useEffect, useRef } from 'react';
import type { Room } from '../types';
import { turnEnded } from '../lib/sessionAttention';
import { sessionReadKey } from '../lib/sessionRead';

const INTERACTIONS = ['pointerdown', 'keydown', 'wheel'] as const;
const PANEL_SELECTOR = '[role="dialog"][aria-label="Session details"]';
const SETTLE_MS = 300;

async function markRead(sessionId: string): Promise<void> {
  const response = await fetch(`/api/sessions/${sessionId}/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ review: 'read' }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
}

/** Desktop: opening or interacting with a finished turn marks it read.
 *  Phone: a finished turn in the visible open conversation is read after a
 *  short dwell too, including while dictating without touching the screen. */
export function useMarkSeenOnOpen(rooms: Room[], selectedSessionId: string | null | undefined,
  options?: { autoReadVisible?: boolean; onMarkedRead?: (id: string, key: string) => void }): void {
  const autoReadVisible = options?.autoReadVisible === true;
  const onMarkedRead = useRef(options?.onMarkedRead);
  onMarkedRead.current = options?.onMarkedRead;
  let found = !selectedSessionId;
  let target: string | null = null;
  let readKey: string | null = null;
  if (selectedSessionId) {
    for (const room of rooms) {
      const session = room.sessions.find(s => s.overlordId === selectedSessionId || s.sessionId === selectedSessionId);
      if (!session) continue;
      found = true;
      if (turnEnded(session) && session.review == null) {
        target = session.sessionId;
        readKey = sessionReadKey(session);
      }
      break;
    }
  }

  const sentRef = useRef<string | null>(null);
  const prevSelectedRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    // A route can arrive before its snapshot. Keep the opening pending until
    // the session exists, so the first delivered finished turn is seen too.
    if (!found) return;
    const justOpened = prevSelectedRef.current !== selectedSessionId;
    prevSelectedRef.current = selectedSessionId;
    if (!target || !readKey) { sentRef.current = null; return; }
    if (sentRef.current === readKey) return;
    const id = target, key = readKey;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const looking = () => document.visibilityState === 'visible' && (autoReadVisible || document.hasFocus());
    const send = () => {
      timer = null;
      if (!looking() || sentRef.current === key) return;
      sentRef.current = key;
      void markRead(id).then(() => onMarkedRead.current?.(id, key))
        .catch(() => { if (sentRef.current === key) sentRef.current = null; });
    };
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = looking() ? setTimeout(send, SETTLE_MS) : null;
    };
    const onInteract = (event: Event) => {
      if (!looking() || timer) return;
      const el = event.target instanceof Element ? event.target : null;
      if (el?.closest(PANEL_SELECTOR)) schedule();
    };
    if (autoReadVisible) schedule();
    else if (justOpened && looking()) send();
    for (const event of INTERACTIONS) window.addEventListener(event, onInteract, { passive: true, capture: true });
    if (autoReadVisible) {
      document.addEventListener('visibilitychange', schedule);
      window.addEventListener('focus', schedule);
    }
    return () => {
      if (timer) clearTimeout(timer);
      for (const event of INTERACTIONS) window.removeEventListener(event, onInteract, { capture: true });
      document.removeEventListener('visibilitychange', schedule);
      window.removeEventListener('focus', schedule);
    };
  }, [target, readKey, found, selectedSessionId, autoReadVisible]);
}
