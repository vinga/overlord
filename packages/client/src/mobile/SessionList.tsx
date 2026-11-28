import React, { useCallback, useState } from 'react';
import type { MobileRoomGroup, MobileSessionList, MobileSessionRow } from './groupSessions';
import { StatusBadge } from './StatusBadge';
import { STARRED_ROOM_ID } from '../lib/sessionStar';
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
    <button className={styles.row} onClick={() => onOpen(row)}>
      <span className={styles.rowName}>{showStar && row.session.starred && <span className={styles.rowStar} aria-label="starred">★ </span>}{row.name}</span>
      {showRoom && <span className={styles.rowRoom}>{row.roomName}</span>}
      <StatusBadge status={row.status} detail={row.statusDetail} />
      {preview && <span className={styles.rowPreview}>{preview}</span>}
    </button>
  );
});

function RoomSection({ room, collapsed, onToggle, onOpen }: {
  room: MobileRoomGroup;
  collapsed: boolean;
  onToggle: (id: string) => void;
  onOpen: (row: MobileSessionRow) => void;
}) {
  return (
    <section className={styles.section}>
      <button className={styles.sectionHeader} aria-expanded={!collapsed} onClick={() => onToggle(room.id)}>
        <span className={styles.sectionChevron} aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
        <span className={styles.sectionName}>{room.name}</span>
        <span className={styles.sectionCount}>{room.rows.length}</span>
      </button>
      {!collapsed && room.rows.map(row => <Row key={row.id} row={row} showRoom={false} onOpen={onOpen} />)}
    </section>
  );
}

export function SessionList({ list, loading, query, onQueryChange, onOpen }: {
  list: MobileSessionList;
  loading: boolean;
  query: string;
  onQueryChange: (q: string) => void;
  onOpen: (row: MobileSessionRow) => void;
}) {
  const [collapsed, setCollapsed] = useState(readCollapsed);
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
          />
        ))}
        {empty && (
          <p className={styles.empty}>
            {loading ? 'Loading sessions…' : searching ? 'Nothing matches the search.' : 'No active sessions.'}
          </p>
        )}
      </main>
    </>
  );
}
