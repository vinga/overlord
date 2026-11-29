import type { OfficeSnapshot, Session } from '../types';
export interface LiteUpdate {
  session?: Session;
  statuses?: Array<{ sessionId: string; status: NonNullable<Session['liteStatus']> }>;
}
/** Replace only the focused session or status flags; keep every other reference. */
export function applyLiteUpdate(snapshot: OfficeSnapshot, update: LiteUpdate): OfficeSnapshot {
  const statuses = new Map(update.statuses?.map(s => [s.sessionId, s.status]));
  let changed = false;
  const rooms = snapshot.rooms.map(room => {
    let roomChanged = false;
    const sessions = room.sessions.map(session => {
      if (update.session?.sessionId === session.sessionId) {
        roomChanged = true; return update.session;
      }
      const status = statuses.get(session.sessionId);
      if (status === undefined || status === session.liteStatus) return session;
      roomChanged = true; return { ...session, liteStatus: status };
    });
    if (!roomChanged) return room;
    changed = true; return { ...room, sessions };
  });
  return changed ? { ...snapshot, rooms } : snapshot;
}
