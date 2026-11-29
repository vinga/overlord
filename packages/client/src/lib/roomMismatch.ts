import type { WorkRow } from './workRows';

/** A room as `GET /api/rooms` lists it. */
export interface RoomOption {
  id: string;
  name: string;
  cwd: string;
  repo?: string;
  gitBranch?: string;
}

export interface RoomMismatch {
  /** The session's leading own PR — the one the notice names. */
  pr: WorkRow & { number: number };
  roomRepo: string;
}

const lc = (s: string) => s.toLowerCase();

/**
 * The session's own PRs all live in another repo than the room's checkout —
 * e.g. it was started in prompting-service but works on extraction-services.
 * Null when the room's repo is unknown, the session has no own PR, or any
 * own PR is in the room's repo. Mentioned PRs never count.
 */
export function findRoomMismatch(own: WorkRow[], roomRepo: string | undefined): RoomMismatch | null {
  if (!roomRepo) return null;
  const prs = own.filter((r): r is WorkRow & { number: number } => r.number !== undefined);
  if (prs.length === 0) return null;
  if (prs.some(r => lc(r.repo) === lc(roomRepo))) return null;
  return { pr: prs[0], roomRepo };
}

/** The room to move to: same repo as the PR, the one on its head branch first,
 *  then by name. Never the current room. */
export function suggestRoom(pr: WorkRow, rooms: RoomOption[], currentCwd: string | undefined): RoomOption | undefined {
  const head = pr.meta?.headRef ?? pr.branch;
  const matches = rooms
    .filter(r => r.cwd !== currentCwd && r.repo && lc(r.repo) === lc(pr.repo))
    .sort((a, b) => a.name.localeCompare(b.name));
  return (head && matches.find(r => r.gitBranch === head)) || matches[0];
}
