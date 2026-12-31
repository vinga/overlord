import React, { useCallback, useEffect, useState } from 'react';
import type { MobileHiddenRoom, MobileRoomGroup, MobileSessionList, MobileSessionRow } from './groupSessions';
import type { Session } from '../types';
import { sessionDisplayName } from '../lib/sessionRef';
import { ago, fetchInactive } from './roomActions';
import { StatusBadge } from './StatusBadge';
import { AppMenuButton } from './AppMenu';
import { STARRED_ROOM_ID } from '../lib/sessionStar';
import { worktreeLabel } from '../lib/worktreeLabel';
import { WorktreeTag } from '../components/WorktreeBadge';
import styles from './mobile.module.css';

const COLLAPSED_KEY = 'overlord:mobileCollapsedRooms';

function readCollapsed(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]') as string[]); } catch { return new Set(); }
}

/** The last reply as plain reading text: no title marker (a signal for the
 *  desktop, not prose) and no markdown punctuation. */
export function previewText(message: string | undefined): string {
  if (!message) return '';
  return message
    .replace(/<<overlord:title>>[\s\S]*?(<<\/overlord:title>>|$)/g, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const Row = React.memo(function Row({ row, showRoom, showStar = true, onOpen }: {
  row: MobileSessionRow;
  showRoom: boolean;
  /** Off inside the Starred section, where every row is starred. */
  showStar?: boolean;
  onOpen: (row: MobileSessionRow) => void;
}) {
  // A title proposal is a marker for the desktop, not something to read.
  const preview = previewText(row.session.lastMessage);
  return (
    <button className={styles.row} data-session-swipe-surface onClick={() => onOpen(row)}>
      <span className={styles.rowName}>{showStar && row.session.starred && <span className={styles.rowStar} aria-label="starred">★ </span>}{row.name}
        {!!row.session.viewAttention && <span className={styles.rowViewBadge} data-view-attention aria-label={`${row.session.viewAttention} waiting for you in views`}>{row.session.viewAttention}</span>}
      </span>
      {showRoom && <span className={styles.rowRoom}>{row.roomName}</span>}
      {row.session.worktrees?.[0] && <WorktreeTag label={worktreeLabel(row.session.worktrees[0].name, row.roomName)} title={`Works in worktree ${row.session.worktrees[0].name}`} />}
      <StatusBadge status={row.status} detail={row.statusDetail} />
      {preview && <span className={styles.rowPreview}>{preview}</span>}
    </button>
  );
});

const INACTIVE_RETRIES = 2;
const INACTIVE_RETRY_MS = 1500;

/** The room's closed sessions. Folded by default; the list is fetched when it
 *  opens and again when the count changes while it is open. */
function InactiveGroup({ room, onOpenId }: { room: MobileRoomGroup; onOpenId: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Session[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setFailed(false);
    // A server restart or a dropped phone connection fails a single request;
    // retry quietly before showing the error.
    const load = (left: number) => {
      fetchInactive(room.id)
        .then(list => { if (alive) setRows(list); })
        .catch(() => {
          if (!alive) return;
          if (left > 0) timer = setTimeout(() => load(left - 1), INACTIVE_RETRY_MS);
          else setFailed(true);
        });
    };
    load(INACTIVE_RETRIES);
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [open, room.id, room.inactiveCount, attempt]);

  return (
    <div className={styles.inactive}>
      <button className={styles.groupHeader} aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span className={styles.sectionChevron} aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span className={styles.groupName}>Inactive</span>
        <span className={styles.sectionCount}>{room.inactiveCount}</span>
      </button>
      {open && (
        rows === null
          ? (failed
            ? (
              <div className={styles.groupNote}>
                Could not load the closed sessions.{' '}
                <button className={styles.inlineRetry} onClick={() => setAttempt(a => a + 1)}>Try again</button>
              </div>
            )
            : <p className={styles.groupNote}>Loading…</p>)
          : rows.map(s => (
            <button key={s.overlordId ?? s.sessionId} className={`${styles.row} ${styles.rowClosed}`}
              onClick={() => onOpenId(s.overlordId ?? s.sessionId)}>
              <span className={styles.rowName}>{s.starred && <span className={styles.rowStar} aria-label="starred">★ </span>}{sessionDisplayName(s)}</span>
              <span className={styles.rowWhen}>Closed{s.lastActivity ? ` · ${ago(s.lastActivity)}` : ''}</span>
            </button>
          ))
      )}
    </div>
  );
}

function RoomSection({ room, collapsed, onToggle, onOpen, onOpenId, onMenu }: {
  room: MobileRoomGroup;
  collapsed: boolean;
  onToggle: (id: string) => void;
  onOpen: (row: MobileSessionRow) => void;
  onOpenId: (id: string) => void;
  onMenu: (room: MobileRoomGroup) => void;
}) {
  return (
    <section className={styles.section}>
      <div className={styles.sectionHeaderRow}>
        <button className={styles.sectionHeader} aria-expanded={!collapsed} onClick={() => onToggle(room.id)}>
          <span className={styles.sectionChevron} aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
          <span className={styles.sectionName}>{room.name}</span>
          <span className={styles.sectionCount}>{room.rows.length}</span>
        </button>
        <button className={styles.roomMenuBtn} aria-label={`Actions for ${room.name}`} onClick={() => onMenu(room)}>
          <span aria-hidden="true">⋯</span>
        </button>
      </div>
      {!collapsed && room.rows.map(row => <Row key={row.id} row={row} showRoom={false} onOpen={onOpen} />)}
      {!collapsed && room.inactiveCount > 0 && <InactiveGroup room={room} onOpenId={onOpenId} />}
    </section>
  );
}

export function SessionList({ list, loading, query, onQueryChange, onOpen, onOpenId, onNewSession, onHideRoom, onShowRoom, notice, onAppMenu, appMenuOpen }: {
  list: MobileSessionList;
  onAppMenu?: () => void;
  appMenuOpen?: boolean;
  loading: boolean;
  query: string;
  onQueryChange: (q: string) => void;
  onOpen: (row: MobileSessionRow) => void;
  /** Open a session by route id — the inactive rows are not live rows. */
  onOpenId: (id: string) => void;
  onNewSession: (room: MobileRoomGroup) => void;
  onHideRoom: (room: { id: string; cwd: string }) => void;
  onShowRoom: (room: MobileHiddenRoom) => void;
  /** A one-line status, e.g. a session being started. */
  notice?: string | null;
}) {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [menuRoom, setMenuRoom] = useState<MobileRoomGroup | null>(null);
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const toggle = useCallback((id: string) => {
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next])); } catch { /* private mode */ }
      return next;
    });
  }, []);
  const searching = query.trim() !== '';
  const empty = list.rooms.length === 0 && list.starred.length === 0;
  const starredFolded = !searching && collapsed.has(STARRED_ROOM_ID);

  return (
    <>
      <header className={styles.topBar}>
        <AppMenuButton onOpen={onAppMenu} expanded={appMenuOpen} />
        <h1 className={styles.title}>Sessions</h1>
      </header>
      <div className={styles.searchWrap}>
        <input
          className={styles.search}
          type="search"
          inputMode="search"
          enterKeyHint="search"
          placeholder="Search sessions, rooms, tickets…"
          aria-label="Search"
          value={query}
          onChange={e => onQueryChange(e.target.value)}
        />
        {searching && (
          <button className={styles.searchClear} onClick={() => onQueryChange('')}>Clear</button>
        )}
      </div>
      {notice && <div className={styles.notice} role="status">{notice}</div>}
      <main className={styles.scroll}>
        {list.starred.length > 0 && (
          <section className={`${styles.section} ${styles.sectionStarred}`}>
            {/* A virtual room: folds like the real ones, and stays folded. */}
            <button className={styles.starredHeader} aria-expanded={!starredFolded} onClick={() => toggle(STARRED_ROOM_ID)}>
              <span className={styles.sectionChevron} aria-hidden="true">{starredFolded ? '▸' : '▾'}</span>
              <span className={styles.starredTitle}><span aria-hidden="true">★</span> Starred</span>
              <span className={styles.sectionCount}>{list.starred.length}</span>
            </button>
            {!starredFolded && list.starred.map(row => <Row key={`s-${row.id}`} row={row} showRoom showStar={false} onOpen={onOpen} />)}
          </section>
        )}
        {list.waiting.length > 0 && (
          <section className={`${styles.section} ${styles.sectionWaiting}`}>
            <div className={styles.waitingHeader}>Waiting for you ({list.waiting.length})</div>
            {list.waiting.map(row => <Row key={`w-${row.id}`} row={row} showRoom onOpen={onOpen} />)}
          </section>
        )}
        {list.rooms.map(room => (
          <RoomSection
            key={room.id}
            room={room}
            // A search shows every match; collapsing would hide what was asked for.
            collapsed={!searching && collapsed.has(room.id)}
            onToggle={toggle}
            onOpen={onOpen}
            onOpenId={onOpenId}
            onMenu={setMenuRoom}
          />
        ))}
        {empty && (
          <p className={styles.empty}>
            {loading ? 'Loading sessions…' : searching ? 'Nothing matches the search.' : 'No rooms.'}
          </p>
        )}
        {!searching && list.hiddenRooms.length > 0 && (
          <section className={styles.section}>
            <button className={styles.sectionHeader} aria-expanded={hiddenOpen} onClick={() => setHiddenOpen(o => !o)}>
              <span className={styles.sectionChevron} aria-hidden="true">{hiddenOpen ? '▾' : '▸'}</span>
              <span className={`${styles.sectionName} ${styles.sectionNameMuted}`}>Hidden rooms</span>
              <span className={styles.sectionCount}>{list.hiddenRooms.length}</span>
            </button>
            {hiddenOpen && list.hiddenRooms.map(room => (
              <div key={room.id} className={styles.hiddenRoom}>
                <span className={styles.hiddenRoomName}>{room.name}</span>
                <button className={styles.showBtn} onClick={() => onShowRoom(room)}>Show</button>
              </div>
            ))}
          </section>
        )}
      </main>
      {menuRoom && (
        <div className={styles.sheetBackdrop} onClick={() => setMenuRoom(null)}>
          <div className={`${styles.sheet} ${styles.actionSheet}`} role="menu" aria-label={`Actions for ${menuRoom.name}`} onClick={e => e.stopPropagation()}>
            <div className={styles.actionHeader}>
              <span className={styles.actionTitle}>{menuRoom.name}</span>
              <button className={styles.actionDismiss} aria-label="Close menu" onClick={() => setMenuRoom(null)}>×</button>
            </div>
            <button className={styles.actionRow} role="menuitem"
              onClick={() => { onNewSession(menuRoom); setMenuRoom(null); }}>
              <span className={styles.actionIcon} aria-hidden="true">＋</span> New session
            </button>
            <button className={styles.actionRow} role="menuitem"
              onClick={() => { onHideRoom(menuRoom); setMenuRoom(null); }}>
              <span className={styles.actionIcon} aria-hidden="true">−</span> Hide room
            </button>
          </div>
        </div>
      )}
    </>
  );
}
