import React, { useEffect, useMemo, useState } from 'react';
import type { Room, Session } from '../types';
import { usePrMeta } from '../hooks/usePrMeta';
import { buildWorkRows, ownPrRefs } from '../lib/workRows';
import { findRoomMismatch, suggestRoom, type RoomOption } from '../lib/roomMismatch';
import styles from './RoomMismatchNotice.module.css';

interface Props {
  session: Pick<Session, 'sessionId' | 'cwd' | 'prRefs' | 'prRefsAuthored' | 'branches' | 'pins'>;
  room: Pick<Room, 'cwd' | 'repo' | 'gitBranch' | 'pullRequest'>;
}

const short = (repo: string) => repo.split('/').pop() ?? repo;

/** Under the session's PRs: its own PR is in another repo than this room's
 *  checkout, so the room's BRANCH is not its work. A small button moves it to
 *  a room that has the PR's repo checked out (display only; the process stays
 *  put). The explanation lives in the tooltip. */
export const RoomMismatchNotice = React.memo(function RoomMismatchNotice({ session, room }: Props) {
  const meta = usePrMeta();
  const ownRefs = useMemo(() => ownPrRefs(session.pins, session.prRefsAuthored), [session.pins, session.prRefsAuthored]);
  const own = useMemo(
    () => buildWorkRows(session.prRefs, ownRefs, session.branches, meta).own,
    [session.prRefs, ownRefs, session.branches, meta],
  );
  const mismatch = useMemo(() => findRoomMismatch(own, room.repo), [own, room.repo]);

  // Rooms are fetched only when there is a mismatch — the common case costs nothing.
  const [rooms, setRooms] = useState<RoomOption[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mismatchKey = mismatch ? `${mismatch.pr.ref}|${room.cwd}` : null;
  useEffect(() => {
    setRooms(null);
    setError(null);
    if (!mismatchKey) return;
    let cancelled = false;
    fetch('/api/rooms')
      .then(r => r.json())
      .then((d: { rooms?: RoomOption[] }) => { if (!cancelled) setRooms(d.rooms ?? []); })
      .catch(() => { /* no suggestion → nothing to show */ });
    return () => { cancelled = true; };
  }, [mismatchKey]);

  const target = mismatch && rooms ? suggestRoom(mismatch.pr, rooms, room.cwd) : undefined;
  if (!mismatch || !target) return null;
  const { pr, roomRepo } = mismatch;
  const roomPrState = room.pullRequest?.state;
  const stale = roomPrState === 'MERGED' || roomPrState === 'CLOSED';

  const tooltip = [
    `PR #${pr.number} is in ${short(pr.repo)}, but this room is ${short(roomRepo)}`
      + (room.gitBranch ? ` (branch ${room.gitBranch}${stale ? `, ${roomPrState!.toLowerCase()}` : ''})` : '') + '.',
    `Move shows this session in ${target.name}${target.gitBranch ? ` (${target.gitBranch})` : ''}.`,
    `Display only — the process keeps running in ${session.cwd}.`,
  ].join('\n');

  const move = () => {
    setError(null);
    void fetch('/api/sessions/room', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: session.sessionId, room: target.cwd }),
    }).then(async r => {
      if (r.ok) return;
      const d = await r.json().catch(() => ({})) as { error?: string };
      setError(d.error ?? `Move failed (${r.status})`);
    }).catch(() => setError('Move failed'));
  };

  return (
    <div className={styles.wrap}>
      <button type="button" className={styles.move} onClick={move} title={tooltip} aria-label={tooltip}>
        <span className={styles.icon} aria-hidden>↪</span>
        <span className={styles.label}>Move to {target.name}</span>
      </button>
      {error && <span className={styles.error}>{error}</span>}
    </div>
  );
});
