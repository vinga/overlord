import type { OfficeSnapshot } from '../types';

/** Starred sessions — the virtual "Starred" room above the room chips. */

export function putStar(sessionId: string, starred: boolean): Promise<Response> {
  return fetch(`/api/sessions/${encodeURIComponent(sessionId)}/star`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ starred }),
  });
}

/** Id of the virtual room in per-browser fold state. Not a real room id. */
export const STARRED_ROOM_ID = '__starred__';

/**
 * Rooms to draw starred sessions from, in list order: the rooms shown in the
 * list first, in their order, then every other room (hidden ones) — a star is a
 * shortcut, so it reaches into rooms that are out of sight.
 */
export function roomsForStarred<T extends { id: string }>(shown: readonly T[], all: readonly T[] | undefined): T[] {
  if (!all) return [...shown];
  const seen = new Set(shown.map(r => r.id));
  return [...shown, ...all.filter(r => !seen.has(r.id))];
}

/** Reflect a confirmed star immediately, without waiting for a throttled tick. */
export function applySessionStar(snapshot: OfficeSnapshot, id: string, starred: boolean): OfficeSnapshot {
  let changed = false;
  const rooms = snapshot.rooms.map(room => {
    let roomChanged = false;
    const sessions = room.sessions.map(session => {
      if (session.sessionId !== id || !!session.starred === starred) return session;
      roomChanged = true; return { ...session, starred };
    });
    if (!roomChanged) return room;
    changed = true; return { ...room, sessions };
  });
  return changed ? { ...snapshot, rooms } : snapshot;
}
