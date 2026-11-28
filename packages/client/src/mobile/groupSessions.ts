import type { Room, Session } from '../types';
import { isAgent, isBusy, hasBackground } from '../lib/sessionAttention';
import { sortRoomSessions, orderKey } from '../lib/roomSessionOrder';
import { sessionDisplayName } from '../lib/sessionRef';

export type MobileStatus = 'question' | 'permission' | 'working' | 'background' | 'unread' | 'idle';

export interface MobileSessionRow {
  /** Route id: the stable overlordId when there is one. */
  id: string;
  session: Session;
  name: string;
  roomName: string;
  status: MobileStatus;
}

export interface MobileRoomGroup {
  id: string;
  name: string;
  rows: MobileSessionRow[];
}

export interface MobileSessionList {
  /** Starred sessions from every room, hidden rooms included. Also listed in
   *  their room. */
  starred: MobileSessionRow[];
  /** Sessions blocked on the user, across all rooms. Also listed in their room. */
  waiting: MobileSessionRow[];
  rooms: MobileRoomGroup[];
}

export const STATUS_LABEL: Record<MobileStatus, string> = {
  question: 'Asking you',
  permission: 'Needs permission',
  working: 'Working',
  background: 'Running in background',
  unread: 'Done, unread',
  idle: 'Idle',
};

export function statusOf(s: Session): MobileStatus {
  if (s.needsPermission) return 'permission';
  if (s.pendingQuestion && !s.questionStale) return 'question';
  if (isBusy(s)) return 'working';
  if (s.liteBackground ?? hasBackground(s)) return 'background';
  if (s.state === 'waiting' && s.review == null) return 'unread';
  return 'idle';
}

const blocksOnUser = (status: MobileStatus) => status === 'question' || status === 'permission';

function matches(row: MobileSessionRow, needle: string): boolean {
  if (!needle) return true;
  const hay = [row.name, row.roomName, ...(row.session.jiraKeys ?? [])].join(' ').toLowerCase();
  return hay.includes(needle);
}

/**
 * The phone's session list: rooms in the order the user arranged them on the
 * desktop, sessions in desk order, plus a pinned section of sessions that are
 * blocked on an answer. Shells, notes and closed sessions are left out — the
 * phone is for talking to agents.
 */
export function groupSessions(input: {
  rooms: Room[];
  sortRooms: <T extends { id: string; name?: string }>(rooms: T[]) => T[];
  getSessionOrder: (roomId: string) => string[];
  customNames?: Record<string, string>;
  query?: string;
}): MobileSessionList {
  const needle = (input.query ?? '').trim().toLowerCase();
  const starred: MobileSessionRow[] = [];
  const waiting: MobileSessionRow[] = [];
  const rooms: MobileRoomGroup[] = [];
  for (const room of input.sortRooms(input.rooms)) {
    // Rooms hidden on the desktop stay out of the way here too; a search still
    // reaches into them, and so does a star.
    const roomListed = !room.hidden || needle !== '';
    const rows: MobileSessionRow[] = [];
    for (const session of sortRoomSessions(room.sessions, input.getSessionOrder(room.id))) {
      if (!isAgent(session) || session.state === 'closed') continue;
      const row: MobileSessionRow = {
        id: orderKey(session),
        session,
        name: sessionDisplayName(session, input.customNames?.[session.sessionId]),
        roomName: room.name,
        status: statusOf(session),
      };
      if (!matches(row, needle)) continue;
      if (session.starred) starred.push(row);
      if (!roomListed) continue;
      rows.push(row);
      if (blocksOnUser(row.status)) waiting.push(row);
    }
    if (rows.length > 0) rooms.push({ id: room.id, name: room.name, rows });
  }
  return { starred, waiting, rooms };
}
