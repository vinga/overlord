const DAY_MS = 24 * 60 * 60 * 1000;

export const PURGE_DAY_OPTIONS = [30, 60, 90, 180] as const;
export const DEFAULT_PURGE_DAYS = 60;

/**
 * Items whose `lastTouched` time is more than `days` days before `now`.
 * `lastTouched` returns epoch ms, or NaN when unknown — an item whose age is
 * unknown is never old, so it can never be bulk-deleted.
 */
export function selectOlderThan<T>(items: T[], days: number, lastTouched: (item: T) => number, now: number = Date.now()): T[] {
  const cutoff = now - days * DAY_MS;
  return items.filter(item => {
    const t = lastTouched(item);
    return !isNaN(t) && t < cutoff;
  });
}

/**
 * Plans not updated for more than `days` days. Every status counts: a plan left
 * `active` for months is abandoned, not live.
 */
export function selectOldPlans<T extends { updatedAt: string }>(plans: T[], days: number, now?: number): T[] {
  return selectOlderThan(plans, days, p => Date.parse(p.updatedAt), now);
}

interface ArchiveAge {
  archivedAt: string;
  lastOpenedAt?: string;
  sessionType?: string;
}

/** When an archived session was last touched: archived, or opened since — whichever is later. */
export function archiveLastTouched(entry: ArchiveAge): number {
  const archived = Date.parse(entry.archivedAt);
  const opened = entry.lastOpenedAt ? Date.parse(entry.lastOpenedAt) : NaN;
  if (isNaN(archived)) return NaN;
  return isNaN(opened) ? archived : Math.max(archived, opened);
}

/**
 * Archived sessions nobody opened for more than `days` days. Notes are never
 * selected: they hold hand-written text, and opening one unarchives it.
 */
export function selectOldArchives<T extends ArchiveAge>(entries: T[], days: number, now?: number): T[] {
  return selectOlderThan(entries.filter(e => e.sessionType !== 'note'), days, archiveLastTouched, now);
}

export interface RoomGroup<T> {
  room: string;
  items: T[];
}

/** Group items by room for a confirm preview: biggest room first, then by name. */
export function groupByRoom<T>(items: T[], roomOf: (item: T) => string): RoomGroup<T>[] {
  const byRoom = new Map<string, T[]>();
  for (const item of items) {
    const room = roomOf(item);
    const list = byRoom.get(room);
    if (list) list.push(item); else byRoom.set(room, [item]);
  }
  return [...byRoom.entries()]
    .map(([room, list]) => ({ room, items: list }))
    .sort((a, b) => b.items.length - a.items.length || a.room.localeCompare(b.room));
}

/** Last path segment of a folder — the room's display name when none is given. */
export function roomLabel(cwd: string): string {
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}
