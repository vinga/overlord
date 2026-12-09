import { useMemo } from 'react';
import type { OfficeSnapshot, Session } from '../types';

/** Asks something of you right now (permission prompt, open question). */
function asks(s: Session): boolean {
  return !!s.needsPermission || (!!s.pendingQuestion && !s.questionStale);
}

/** A session waits for you: it asks something, or finished a turn you have not
 *  read. Same rule as the phone's status dots. Shells and notes never wait. */
export function isWaiting(s: Session): boolean {
  if (s.state === 'closed' || s.sessionType === 'raw' || s.sessionType === 'note') return false;
  return asks(s) || (s.state === 'waiting' && s.review == null);
}

/** Waiting sessions in the order Alt+N visits them: questions and permission
 *  prompts first, then unread finished turns; longest-waiting first in each. */
export function waitingSessions(snapshot: OfficeSnapshot | null | undefined): Session[] {
  const seen = new Set<string>();
  const out: Session[] = [];
  for (const room of snapshot?.rooms ?? []) {
    for (const s of room.sessions) {
      const id = s.overlordId ?? s.sessionId;
      if (seen.has(id) || !isWaiting(s)) continue;
      seen.add(id);
      out.push(s);
    }
  }
  const t = (s: Session) => Date.parse(s.lastActivity) || 0;
  return out.sort((a, b) => (Number(asks(b)) - Number(asks(a))) || (t(a) - t(b)));
}

/** The session Alt+N opens: the first waiting one after the one open now, wrapping. */
export function nextWaiting(list: readonly Session[], currentId: string | null): Session | undefined {
  if (list.length === 0) return undefined;
  const at = list.findIndex(s => s.overlordId === currentId || s.sessionId === currentId);
  return list[(at + 1) % list.length];
}

export function useWaitingSessions(snapshot: OfficeSnapshot | null | undefined): Session[] {
  return useMemo(() => waitingSessions(snapshot), [snapshot]);
}
