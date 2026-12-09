import type { Room, Session } from '../types';
import { isAgent, isBusy, hasBackground } from '../lib/sessionAttention';
import { sortRoomSessions, orderKey } from '../lib/roomSessionOrder';
import { sessionDisplayName } from '../lib/sessionRef';

export type MobileStatus = 'question' | 'permission' | 'working' | 'background' | 'unread' | 'idle' | 'closed';

export interface MobileSessionRow {
  /** Route id: the stable overlordId when there is one. */
  id: string;
  session: Session;
  name: string;
  roomName: string;
  /** The room's folder. Lite sessions carry no `cwd`, so room-keyed calls
   *  (room notes, new session) use this. */
  roomCwd: string;
  status: MobileStatus;
  /** What the status is about: the background work's description. */
  statusDetail?: string;
}

export interface MobileRoomGroup {
  id: string;
  name: string;
  cwd: string;
  rows: MobileSessionRow[];
  /** Closed sessions in the room — the "Inactive" group, loaded when opened. */
  inactiveCount: number;
  /** The room's sessions as sent, for picking a free name for a new one. */
  sessions: Session[];
}

export interface MobileHiddenRoom { id: string; name: string; cwd: string }

export interface MobileSessionList {
  /** Starred sessions from every room, hidden rooms included. Also listed in
   *  their room. */
  starred: MobileSessionRow[];
  /** Sessions blocked on the user, across all rooms. Also listed in their room. */
  waiting: MobileSessionRow[];
  /** Every room that is not hidden — also one with no live session, so its
   *  inactive sessions can be reached and a new one started. */
  rooms: MobileRoomGroup[];
  hiddenRooms: MobileHiddenRoom[];
}

export const STATUS_LABEL: Record<MobileStatus, string> = {
  question: 'Asking you',
  permission: 'Needs permission',
  working: 'Working',
  background: 'Running in background',
  unread: 'Done, unread',
  idle: 'Idle',
  closed: 'Closed',
};

export function statusOf(s: Session): MobileStatus {
  if (s.liteStatus) return s.liteStatus;
  if (s.state === 'closed') return 'closed';
  if (s.needsPermission) return 'permission';
  if (s.pendingQuestion && !s.questionStale) return 'question';
  if (isBusy(s)) return 'working';
  if (s.liteBackground ?? hasBackground(s)) return 'background';
  if (s.state === 'waiting' && s.review == null) return 'unread';
  return 'idle';
}

/** What runs in the background: the lite snapshot's label, or the same thing
 *  read off the full snapshot's lists (desktop forced into the phone shell). */
export function backgroundDetail(s: Session): string | undefined {
  if (s.liteBackgroundLabel) return s.liteBackgroundLabel;
  const names = [
    ...(s.backgroundTasks ?? []).map(t => t.description ?? 'Background command'),
    ...(s.activeMonitors ?? []).map(m => m.target || 'Monitor'),
  ];
  if (names.length === 0) return undefined;
  return names.length > 1 ? `${names[0]} +${names.length - 1}` : names[0];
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
  const hiddenRooms: MobileHiddenRoom[] = [];
  for (const room of input.sortRooms(input.rooms)) {
    if (room.hidden) hiddenRooms.push({ id: room.id, name: room.name, cwd: room.cwd });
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
        roomCwd: room.cwd,
        status: statusOf(session),
      };
      if (row.status === 'background') row.statusDetail = backgroundDetail(session);
      if (!matches(row, needle)) continue;
      if (session.starred) starred.push(row);
      if (!roomListed) continue;
      rows.push(row);
      if (blocksOnUser(row.status)) waiting.push(row);
    }
    // A search lists only rooms with a match; otherwise every visible room.
    if (roomListed && (rows.length > 0 || needle === '')) {
      rooms.push({ id: room.id, name: room.name, cwd: room.cwd, rows, inactiveCount: room.inactiveCount ?? 0, sessions: room.sessions });
    }
  }
  return { starred, waiting, rooms, hiddenRooms };
}

/** The row for one session by route id, whatever its state — the open
 *  conversation may be a closed session, which the list leaves out. */
export function findRow(rooms: Room[], id: string, customNames?: Record<string, string>): MobileSessionRow | null {
  let closed: MobileSessionRow | null = null;
  for (const room of rooms) {
    for (const session of room.sessions) {
      if (orderKey(session) !== id && session.sessionId !== id) continue;
      const row: MobileSessionRow = {
        id: orderKey(session),
        session,
        name: sessionDisplayName(session, customNames?.[session.sessionId]),
        roomName: room.name,
        roomCwd: room.cwd,
        status: statusOf(session),
      };
      if (row.status === 'background') row.statusDetail = backgroundDetail(session);
      // A lineage can have a closed record next to its live one: prefer live.
      if (session.state !== 'closed') return row;
      closed ??= row;
    }
  }
  return closed;
}
