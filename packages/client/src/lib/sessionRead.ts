import type { OfficeSnapshot, Session } from '../types';

export function sessionReadKey(session: Session): string {
  const last = session.activityFeed?.[session.activityFeed.length - 1];
  return JSON.stringify([session.sessionId, session.lastMessage, last?.timestamp, last?.content]);
}

/** Apply the confirmed POST locally instead of waiting for a throttled WS tick.
 *  A late acknowledgement must never mark a newer reply read. */
export function applyReadReceipt(snapshot: OfficeSnapshot, id: string, expectedKey: string): OfficeSnapshot {
  let changed = false;
  const rooms = snapshot.rooms.map(room => {
    let roomChanged = false;
    const sessions = room.sessions.map(session => {
      if (session.sessionId !== id || sessionReadKey(session) !== expectedKey) return session;
      if (session.review === 'read' && session.liteStatus !== 'unread') return session;
      roomChanged = true;
      return { ...session, review: 'read' as const, ...(session.liteStatus === 'unread' ? { liteStatus: 'idle' as const } : {}) };
    });
    if (!roomChanged) return room;
    changed = true; return { ...room, sessions };
  });
  return changed ? { ...snapshot, rooms } : snapshot;
}
