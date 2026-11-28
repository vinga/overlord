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
