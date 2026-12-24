import type { Room, Session } from '../types';
import { pickSessionName } from '../components/quickSpawn';

/** Hide or show a room, for every device: the flag lives in the room's config
 *  on the server. */
export async function setRoomHidden(cwd: string, hidden: boolean): Promise<boolean> {
  try {
    const r = await fetch('/api/room-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd, hidden }),
    });
    return r.ok;
  } catch {
    return false;
  }
}

/** A room's closed sessions. Not part of the snapshot stream — there are far
 *  more of them than live ones — so they are fetched when the group opens. */
export async function fetchInactive(roomId: string): Promise<Session[]> {
  const r = await fetch(`/api/lite/inactive?room=${encodeURIComponent(roomId)}`);
  if (!r.ok) throw new Error(`inactive list failed: ${r.status}`);
  const data = await r.json() as { sessions?: Session[] };
  return data.sessions ?? [];
}

/** Start a session in a room the way the desktop's quick spawn does: default
 *  provider, a free name from the pool. Returns the name, which is how the
 *  caller recognises the session once it shows up in the snapshot. */
export function newSession(sendMessage: (msg: object) => boolean, room: Pick<Room, 'cwd' | 'sessions'>): string | null {
  const name = pickSessionName(room as Room, {});
  const sent = sendMessage({ type: 'terminal:spawn', cwd: room.cwd, name, cols: 120, rows: 30, autoTitle: true });
  return sent ? name : null;
}

/** "3 h ago" — coarse on purpose: it labels sessions that are days old. */
export function ago(iso: string | undefined, now: number = Date.now()): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return '';
  const min = Math.max(0, Math.round((now - t) / 60_000));
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}
