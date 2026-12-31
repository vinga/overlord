import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PendingStopPill } from './PendingStopPill';
import { createPortal } from 'react-dom';
import type { Room, Session } from '../types';
import { expandRoom } from '../hooks/useRoomCollapsed';
import { putStar, roomsForStarred, STARRED_ROOM_ID } from '../lib/sessionStar';
import { useRoomOrder } from '../hooks/useRoomOrder';
import { sortRoomSessions } from '../lib/roomSessionOrder';
import { worktreeLabel } from '../lib/worktreeLabel';
import { WorktreeTag } from './WorktreeBadge';
import { hasBackground, isAgent, isBusy, turnEnded, viewAttention } from '../lib/sessionAttention';
import { SOURCE_LABEL, type MatchSnippet, type SearchSource } from '../lib/searchSources';
import { BoldExcerpt, occurrences } from '../lib/search';
import { GROUPS_COLLAPSED_EVENT, groupKey, readCollapsedGroups, renameGroup, writeCollapsedGroups } from '../lib/sessionGroups';
import { useShowClosedSessions } from '../lib/showClosedSessions';
import { renderMarkdown } from '../lib/renderMarkdown';
import styles from './RoomTabs.module.css';
import { MarqueeText } from './MarqueeText';
import { DeskMenu } from './DeskMenu';
import { InactiveMenu, type InactiveMenuItem } from './InactiveMenu';
import { formatSessionRef, sessionDisplayName } from '../lib/sessionRef';

/** What a row's session menu can do beyond what the menu does by itself. */
export interface SessionMenuActions {
  onClose?: (sessionId: string) => void;
  onArchive?: (sessionId: string) => void;
  onDelete?: (sessionId: string) => void;
  onClone?: (sessionId: string) => void;
  onResume?: (sessionId: string, cwd: string) => void;
}

interface RoomTabsProps {
  /** Shown beside the Active filter (the hidden-rooms button). */
  filterExtra?: React.ReactNode;
  rooms: Room[];
  archiveCounts?: Record<string, number>;
  sessionCounts?: Record<string, number>;
  onHide?: (roomId: string, cwd: string) => void;
  /** Hover "+" on a room row: open the New session dialog for that room's folder. */
  /** `group` set: the group head's "+" — the new session is filed under it. */
  onNewSession?: (cwd: string, group?: string) => void;
  /** The scrolling grid container — tabs scroll it and track which room is on top. */
  scrollRef: React.RefObject<HTMLDivElement>;
  /** Drag-to-reorder: moves `draggedId` in front of `targetId` (shared room order). */
  onMove: (draggedId: string, targetId: string) => void;
  /** Settings toggle: list each room's open sessions as clickable dots. */
  showSessions?: boolean;
  customNames?: Record<string, string>;
  selectedSessionId?: string | null;
  onSelectSession?: (session: Session) => void;
  /** Room shown in the panel (its details, or the open session's room). */
  openRoomId?: string | null;
  /** Tab click: also opens the room's details in the panel. */
  onOpenRoom?: (roomId: string) => void;
  /** Docked as a column left of the rooms (horizontal layout) instead of a row. */
  side?: boolean;
  /** List closed sessions too (dimmed) — on while a search is active, so a
   *  match in a closed session is reachable from the list. */
  includeClosed?: boolean;
  /** While searching: where the query matched per sessionId (labels under the name). */
  matchSources?: Record<string, SearchSource[]> | null;
  /** While searching: the text around the match per sessionId, and the query to mark in it. */
  matchSnippets?: Record<string, MatchSnippet[]> | null;
  matchQuery?: string;
  /** Every room, hidden ones included — starred sessions are listed in the
   *  virtual "Starred" room even when their own room is not in `rooms`. */
  allRooms?: Room[];
  /** Row menu ("⋯" or right-click). Pass a stable object: this list is memo'd. */
  sessionActions?: SessionMenuActions;
}

/** `unseen` = waiting on you and not opened since; `seen` = waiting, already opened (or marked read);
 *  `closed` = no live process (listed only while searching). */
type DotStatus = 'busy' | 'unseen' | 'seen' | 'idle' | 'closed';

interface SessionDot {
  /** overlordId when present — stable across /clear. */
  id: string;
  sessionId: string;
  name: string;
  status: DotStatus;
  /** Background command, Monitor watch, or scheduled wakeup in flight. */
  background: boolean;
  /** Things in its views that wait on the user. */
  waiting?: number;
  /** The session's colour when you picked one — unset for the default orange. */
  tint?: string;
  /** While searching: where the query matched. */
  sources?: SearchSource[];
  snippets?: MatchSnippet[];
  /** Group (tag) it is filed under in this list. */
  group?: string;
  starred?: boolean;
  /** Short name of the git worktree it works in. */
  worktree?: string;
  pendingStop?: { action: 'close' | 'archive' };
}

/** A row of the virtual "Starred" room: a dot plus the room it lives in. */
interface StarredDot extends SessionDot { roomId: string; roomName: string }

interface TabInfo {
  id: string;
  name: string;
  cwd: string;
  waiting: number;
  sessions: SessionDot[];
}

/** The default worker orange (hue 30, saturation 75%) at any lightness. */
const DEFAULT_COLOR_RE = /^hsl\(\s*30(?:\.0+)?\s*,\s*75(?:\.0+)?%/;
const customTint = (color: string | undefined) =>
  color && !DEFAULT_COLOR_RE.test(color) ? color : undefined;

const isWaiting = (s: Session) => isAgent(s) && s.state === 'waiting' && s.review == null;
const folderName = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
const dotId = (s: Session) => s.overlordId ?? s.sessionId;

function sessionDots(sessions: Session[], customNames: Record<string, string>, includeClosed: boolean, matchSources?: Record<string, SearchSource[]> | null, matchSnippets?: Record<string, MatchSnippet[]> | null): SessionDot[] {
  const seen = new Set<string>();
  const out: SessionDot[] = [];
  for (const s of sessions) {
    // Closed sessions are listed too — ungrouped ones under "Inactive", last in the room.
    const id = dotId(s);
    if (seen.has(id)) continue;
    seen.add(id);
    const status: DotStatus = s.state === 'closed' ? 'closed'
      : s.sessionType === 'note' ? 'seen' // a note is a standing to-do for you
      : isBusy(s) ? 'busy'
      // `review` ('read') is set when you open the session — see useMarkSeenOnOpen.
      // A finished turn is unseen even with a wakeup/background task pending,
      // and keeps the `seen` ring once read (the blue dot marks the background work).
      : turnEnded(s) ? (s.review == null ? 'unseen' : 'seen')
      : 'idle';
    out.push({
      id,
      sessionId: s.sessionId,
      name: customNames[s.sessionId] ?? s.proposedName ?? s.slug ?? s.sessionId.slice(0, 8),
      status,
      background: hasBackground(s),
      ...(viewAttention(s) > 0 ? { waiting: viewAttention(s) } : {}),
      tint: customTint(s.color),
      ...(matchSources?.[s.sessionId]?.length ? { sources: matchSources[s.sessionId] } : {}),
      ...(matchSnippets?.[s.sessionId]?.length ? { snippets: matchSnippets[s.sessionId] } : {}),
      ...(s.group ? { group: s.group } : {}),
      ...(s.starred ? { starred: true } : {}),
      ...(s.worktrees?.[0] ? { worktree: worktreeLabel(s.worktrees[0].name, folderName(s.roomCwd ?? s.cwd)) } : {}),
      ...(s.pendingStop ? { pendingStop: s.pendingStop } : {}),
    });
  }
  return out;
}

const STATUS_LABEL: Record<DotStatus, string> = {
  busy: 'working',
  unseen: 'waiting for input — not seen yet',
  seen: 'waiting for input — seen',
  idle: 'idle',
  closed: 'closed',
};

function roomEl(container: HTMLElement, id: string): HTMLElement | null {
  return container.querySelector(`[data-room-id="${CSS.escape(id)}"]`);
}

const NO_NAMES: Record<string, string> = {};

/** Quick filter above the list: only sessions working (violet) or waiting for
 *  you (green). A session you open stays this long after it stops matching, so
 *  it does not vanish under the click. Nothing else lingers. */
const QUICK_FILTER_KEY = 'overlord:roomTabsQuickFilter';
const QUICK_LINGER_MS = 5 * 60_000;
const isActiveDot = (d: SessionDot) => d.status === 'busy' || d.status === 'unseen';
/** The star chip's three states: the Starred room on top (sessions also in
 *  their rooms), only starred sessions, or no Starred room at all. */
type StarMode = 'room' | 'only' | 'off';
const STAR_MODE_KEY = 'overlord:roomTabsStarMode';
const STAR_MODES: StarMode[] = ['room', 'only', 'off'];
const STAR_LABEL: Record<StarMode, string> = { room: 'Top', only: 'Only', off: 'Off' };
const STAR_TITLE: Record<StarMode, string> = {
  room: 'Starred sessions on top, and in their rooms. Click: show only starred',
  only: 'Only starred sessions. Click: no Starred group',
  off: 'No Starred group; stars only mark sessions. Click: Starred on top',
};
function readStarMode(): StarMode {
  try { const v = localStorage.getItem(STAR_MODE_KEY); return v === 'only' || v === 'off' ? v : 'room'; } catch { return 'room'; }
}
function readQuickFilter(): boolean {
  try {
    const raw = JSON.parse(localStorage.getItem(QUICK_FILTER_KEY) ?? 'false') as unknown;
    return raw === true || (Array.isArray(raw) && raw.length > 0);
  } catch { return false; }
}

/** Fold key of the built-in "Inactive" group — NUL keeps it apart from any user group name. */
const INACTIVE_GROUP = '\u0000inactive';

/** Ungrouped sessions first, then each group in order of its first session.
 *  Closed sessions without a group go to `inactive`, rendered last; a grouped one
 *  stays in its group (dimmed). */
export function splitGroups(dots: SessionDot[]): { loose: SessionDot[]; groups: [string, SessionDot[]][]; inactive: SessionDot[] } {
  const loose: SessionDot[] = [];
  const inactive: SessionDot[] = [];
  const groups = new Map<string, SessionDot[]>();
  for (const d of dots) {
    if (!d.group) { (d.status === 'closed' ? inactive : loose).push(d); continue; }
    const g = groups.get(d.group);
    if (g) g.push(d); else groups.set(d.group, [d]);
  }
  return { loose, groups: [...groups], inactive };
}

/** The open row menu; `id` is the dot's (stable across /clear). */
interface RowMenuState { x: number; y: number; roomId: string; id: string; sessionId: string }

/** Rooms whose session list is folded in the side list; per browser. */
const COLLAPSED_KEY = 'overlord:roomTabsCollapsed';
function readCollapsed(key = COLLAPSED_KEY): Set<string> {
  try {
    const raw = localStorage.getItem(key);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

export const RoomTabs = React.memo(function RoomTabs({
  rooms, archiveCounts, sessionCounts, onHide, onNewSession, scrollRef, onMove, showSessions = false, customNames = NO_NAMES, selectedSessionId, onSelectSession, openRoomId, onOpenRoom, side = false, includeClosed = false, matchSources, matchSnippets, matchQuery = '', allRooms, filterExtra, sessionActions,
}: RoomTabsProps) {
  // Session dots follow the desk order inside each room (drag order, then oldest first).
  const { getOrder } = useRoomOrder();
  // Snapshot ticks rebuild rooms; tabs only re-render when what they show changes.
  const tabsKey = rooms
    .map(r => {
      const waiting = r.sessions.filter(isWaiting).length;
      const dots = showSessions ? JSON.stringify(sessionDots(sortRoomSessions(r.sessions, getOrder(r.id)), customNames, includeClosed, matchSources, matchSnippets)) : '[]';
      return `${r.id}\u0001${r.name}\u0001${r.cwd}\u0001${waiting}\u0001${dots}`;
    })
    .join('\u0002');
  const tabs = useMemo<TabInfo[]>(
    () => (tabsKey ? tabsKey.split('\u0002') : []).map(row => {
      const [id, name, cwd, waiting, dots] = row.split('\u0001');
      return { id, name, cwd, waiting: Number(waiting), sessions: JSON.parse(dots) as SessionDot[] };
    }),
    [tabsKey],
  );

  // The virtual "Starred" room: starred sessions of every room, the listed
  // rooms first. Same string-key memo as the tabs, so a snapshot tick that
  // changes nothing here re-renders nothing.
  // While a search is on (includeClosed), only the matching sessions: `rooms` is already filtered.
  const starredKey = showSessions
    ? JSON.stringify(roomsForStarred(rooms, includeClosed ? undefined : allRooms).flatMap(r =>
      sessionDots(sortRoomSessions(r.sessions, getOrder(r.id)), customNames, includeClosed)
        .filter(d => d.starred)
        .map(d => ({ ...d, roomId: r.id, roomName: r.name }))))
    : '[]';
  const starred = useMemo<StarredDot[]>(() => JSON.parse(starredKey) as StarredDot[], [starredKey]);

  // Quick filter: with one or both on, only matching rows, rooms without any
  // drop out, and folds are ignored so nothing matching stays hidden.
  const [quick, setQuick] = useState<boolean>(readQuickFilter);
  const toggleQuick = () => setQuick(prev => {
    try { localStorage.setItem(QUICK_FILTER_KEY, JSON.stringify(!prev)); } catch { /* private mode */ }
    return !prev;
  });
  const filtering = showSessions && quick;
  // Set from the room-visibility menu (hidden-rooms button).
  const showClosed = useShowClosedSessions();
  const [starMode, setStarMode] = useState<StarMode>(readStarMode);
  const cycleStarMode = () => setStarMode(prev => {
    const next = STAR_MODES[(STAR_MODES.indexOf(prev) + 1) % STAR_MODES.length];
    try { localStorage.setItem(STAR_MODE_KEY, next); } catch { /* private mode */ }
    return next;
  });
  // Active overrides the star chip: every active session, no Starred group.
  const effectiveStarMode: StarMode = filtering ? 'off' : starMode;
  const starOnly = showSessions && effectiveStarMode === 'only';
  // A narrowed list ignores folds, so nothing it keeps stays hidden.
  const narrowed = filtering || starOnly;
  // When you left each session you had open; it lingers QUICK_LINGER_MS after.
  const openedAt = useRef(new Map<string, number>());
  const prevSelected = useRef(selectedSessionId);
  // Recorded during render, before the memo below runs: an effect fires after
  // it, so the session just left vanished until the next 20 s re-check.
  if (prevSelected.current !== selectedSessionId) {
    if (prevSelected.current) openedAt.current.set(prevSelected.current, Date.now());
    prevSelected.current = selectedSessionId;
  }
  // Re-evaluate lingering rows every 20 s while the filter is on.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!filtering) return;
    const id = setInterval(() => setNow(Date.now()), 20_000);
    return () => clearInterval(id);
  }, [filtering]);
  const keep = (d: SessionDot, at: number): boolean => {
    if (isActiveDot(d)) return true;
    const opened = openedAt.current.get(d.id) ?? openedAt.current.get(d.sessionId);
    // The open session itself stays while it is open, and 5 min after.
    return d.id === selectedSessionId || d.sessionId === selectedSessionId
      || (opened !== undefined && at - opened < QUICK_LINGER_MS);
  };
  const shownTabs = useMemo(() => {
    if (!narrowed) return tabs;
    const at = Date.now();
    return tabs
      .map(t => ({ ...t, sessions: t.sessions.filter(d => (!starOnly || d.starred) && (!filtering || keep(d, at))) }))
      .filter(t => t.sessions.length > 0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, filtering, starOnly, now, selectedSessionId]);
  const shownStarred = useMemo(() => {
    if (effectiveStarMode !== 'room') return [];
    if (!filtering) return starred;
    const at = Date.now();
    return starred.filter(d => keep(d, at));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [starred, filtering, effectiveStarMode, now, selectedSessionId]);
  const activeCount = useMemo(() => {
    const ids = new Set<string>();
    for (const t of tabs) for (const d of t.sessions) if (isActiveDot(d)) ids.add(d.id);
    return ids.size;
  }, [tabs]);

  // The click handler needs the live Session object, not the memoized dot.
  const roomsRef = useRef(rooms);
  roomsRef.current = rooms;
  const allRoomsRef = useRef(allRooms);
  allRoomsRef.current = allRooms;
  const openSession = (roomId: string, sessionId: string) => {
    const room = roomsRef.current.find(r => r.id === roomId) ?? allRoomsRef.current?.find(r => r.id === roomId);
    const session = room?.sessions.find(s => s.sessionId === sessionId);
    if (session) onSelectSession?.(session);
  };

  // Hover a row ~0.5 s: a card with the agent's last message. Read from the
  // snapshot — the session is not opened, so nothing is marked read.
  const [peek, setPeek] = useState<{ roomId: string; sessionId: string; top: number; left: number; status: DotStatus; background: boolean; roomName?: string } | null>(null);
  const peekTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startPeek = (el: HTMLElement, roomId: string, sessionId: string, d: SessionDot, roomName?: string) => {
    if (menu) return; // the card would cover the row menu
    if (peekTimer.current) clearTimeout(peekTimer.current);
    peekTimer.current = setTimeout(() => {
      const r = el.getBoundingClientRect();
      setPeek({ roomId, sessionId, top: r.top - 4, left: r.right + 10, status: d.status, background: !!d.background, roomName });
    }, 500);
  };
  const endPeek = () => {
    if (peekTimer.current) clearTimeout(peekTimer.current);
    peekTimer.current = null;
    setPeek(null);
  };
  useEffect(() => () => { if (peekTimer.current) clearTimeout(peekTimer.current); }, []);
  const peekSession = peek
    ? (roomsRef.current.find(r => r.id === peek.roomId) ?? allRoomsRef.current?.find(r => r.id === peek.roomId))
      ?.sessions.find(s => s.sessionId === peek.sessionId)
    : undefined;

  const [activeId, setActiveId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsed);
  const toggleCollapsed = (id: string) => setCollapsed(prev => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next])); } catch { /* private mode */ }
    return next;
  });
  const [groupsCollapsed, setGroupsCollapsed] = useState<Set<string>>(readCollapsedGroups);
  const toggleGroup = (key: string) => setGroupsCollapsed(prev => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    writeCollapsedGroups(next);
    return next;
  });
  // A rename from the session menu moves the folded state in storage.
  useEffect(() => {
    const sync = () => setGroupsCollapsed(readCollapsedGroups());
    window.addEventListener(GROUPS_COLLAPSED_EVENT, sync);
    return () => window.removeEventListener(GROUPS_COLLAPSED_EVENT, sync);
  }, []);

  // "⋯" or right-click on a session row: the session menu, one for the whole list.
  const [menu, setMenu] = useState<RowMenuState | null>(null);
  const openMenu = (x: number, y: number, roomId: string, d: SessionDot) => {
    endPeek();
    setMenu({ x, y, roomId, id: d.id, sessionId: d.sessionId });
  };
  // The live objects. `allRooms` first: a search narrows `rooms`, and the group
  // picker needs every session of the room.
  const menuTarget = (() => {
    if (!menu) return null;
    for (const list of [allRooms, rooms]) {
      const r = list?.find(x => x.id === menu.roomId);
      const session = r?.sessions.find(x => dotId(x) === menu.id);
      if (r && session) return { room: r, session };
    }
    return null;
  })();
  // The session left the room (archived elsewhere, moved): nothing to act on.
  const menuOrphaned = !!menu && !menuTarget;
  useEffect(() => { if (menuOrphaned) setMenu(null); }, [menuOrphaned]);

  // "⋯" or right-click on the Inactive head. The rows are frozen when it opens,
  // so the names shown for confirmation are exactly what gets deleted.
  const [inactiveMenu, setInactiveMenu] = useState<{ x: number; y: number; roomId: string; items: InactiveMenuItem[] } | null>(null);
  const openInactiveMenu = (x: number, y: number, roomId: string, dots: SessionDot[]) => {
    endPeek();
    setMenu(null);
    setInactiveMenu({ x, y, roomId, items: dots.map(d => ({ id: d.id, name: d.name, starred: d.starred })) });
  };
  const deleteInactive = (roomId: string, ids: string[]) => {
    const live = (allRoomsRef.current?.find(r => r.id === roomId) ?? roomsRef.current.find(r => r.id === roomId))?.sessions ?? [];
    for (const id of ids) {
      const s = live.find(x => dotId(x) === id);
      // Resumed or filed under a group since the menu opened: no longer in Inactive.
      if (s && s.state === 'closed' && !s.group) sessionActions?.onDelete?.(s.sessionId);
    }
  };

  // Double-click on a group head renames it — every session in it moves along.
  const [renaming, setRenaming] = useState<string | null>(null);
  const renameGroupAt = (roomId: string, dots: SessionDot[], from: string, to: string) => {
    setRenaming(null);
    if (renameGroup(roomId, dots, from, to)) setGroupsCollapsed(readCollapsedGroups());
  };

  // Highlight the room whose top is closest to the scroll container's top edge.
  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const top = container.getBoundingClientRect().top;
      let best: { id: string; dist: number } | null = null;
      for (const t of tabs) {
        const el = roomEl(container, t.id);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom <= top + 24) continue; // scrolled past
        const dist = Math.abs(r.top - top);
        if (!best || dist < best.dist) best = { id: t.id, dist };
      }
      setActiveId(best?.id ?? null);
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(update); };
    update();
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      container.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [tabs, scrollRef]);

  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const endDrag = () => { setDraggedId(null); setDropTargetId(null); };

  // One click to star: an outline star at the end of every session row, shown
  // on hover; solid and always visible once the session is starred. A span, not
  // a button — the row itself is one. Starred-room rows carry it too.
  const rowTools = (d: SessionDot, roomId: string) => (<>
    <span
      role="button"
      tabIndex={-1}
      className={styles.moreBtn}
      title="Close, archive and more (or right-click the row)"
      aria-label={`Options for ${d.name}`}
      aria-haspopup="menu"
      aria-expanded={menu?.id === d.id && menu.roomId === roomId}
      // Keeps the open menu's outside-click handler from closing it just before this click toggles it.
      onMouseDown={(e) => { if (menu?.id === d.id) e.stopPropagation(); }}
      onClick={(e) => {
        e.stopPropagation();
        if (menu?.id === d.id) { setMenu(null); return; }
        const r = e.currentTarget.getBoundingClientRect();
        openMenu(r.left, r.bottom + 4, roomId, d);
      }}
    >
      <svg width="12" height="4" viewBox="0 0 12 4" fill="currentColor" aria-hidden="true">
        <circle cx="2" cy="2" r="1.3" /><circle cx="6" cy="2" r="1.3" /><circle cx="10" cy="2" r="1.3" />
      </svg>
    </span>
    <span
      role="button"
      tabIndex={-1}
      className={`${styles.starToggle} ${d.starred ? styles.starToggleOn : ''}`}
      title={d.starred ? 'Unstar' : 'Star — also list it in Starred at the top'}
      aria-label={d.starred ? `Unstar ${d.name}` : `Star ${d.name}`}
      aria-pressed={d.starred === true}
      onClick={(e) => { e.stopPropagation(); void putStar(d.sessionId, !d.starred); }}
    >
      {d.starred ? '★' : '☆'}
    </span>
  </>);

  if (tabs.length === 0 && starred.length === 0) return null;

  const jump = (id: string) => {
    const container = scrollRef.current;
    if (!container) return;
    expandRoom(id);
    setActiveId(id);
    // Expanding may reflow the grid — scroll on the next frame.
    requestAnimationFrame(() => {
      const el = roomEl(container, id);
      if (!el) return;
      const offset = el.getBoundingClientRect().top - container.getBoundingClientRect().top;
      container.scrollTo({ top: container.scrollTop + offset - 12, behavior: 'smooth' });
    });
  };

  return (
    <nav className={`${styles.strip} ${side ? styles.side : ''}`} aria-label="Rooms">
      {(showSessions || filterExtra) && (
        <div className={styles.quickFilters}>
          {filterExtra}
          {showSessions && <span className={styles.quickRight}>
          {!quick && <button type="button" className={styles.quickFilter} data-star-mode={starMode}
            aria-label={`Starred: ${STAR_LABEL[starMode]}`} title={STAR_TITLE[starMode]} onClick={cycleStarMode}>
            <span className={styles.starChipIcon} aria-hidden="true">{starMode === 'off' ? '☆' : '★'}</span>
            {STAR_LABEL[starMode]}
          </button>}
          <button type="button" className={styles.quickFilter} aria-pressed={quick}
            title={quick ? 'Show every session again' : 'Show only running sessions: working, or waiting for you (a session you just left stays 5 min)'}
            onClick={toggleQuick}>
            <span className={styles.quickDots} aria-hidden="true"><span className={styles.busy}><span className={styles.statusDot} /></span><span className={styles.unseen}><span className={styles.statusDot} /></span></span>
            Running <span className={styles.quickCount}>{activeCount}</span>
          </button>
          </span>}
        </div>
      )}
      {shownStarred.length > 0 && (() => {
        const folded = !narrowed && collapsed.has(STARRED_ROOM_ID);
        return (
          <div className={[styles.tab, styles.starredTab, folded ? '' : styles.withSessions].filter(Boolean).join(' ')}
            data-room-tab={STARRED_ROOM_ID}>
            <button type="button" className={styles.foldBtn}
              aria-expanded={!folded}
              aria-label={`${folded ? 'Expand' : 'Collapse'} Starred`}
              title={folded ? 'Show sessions' : 'Hide sessions'}
              onClick={() => toggleCollapsed(STARRED_ROOM_ID)}>
              <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
                style={{ transform: folded ? 'rotate(-90deg)' : undefined }}>
                <polyline points="2 3.5 5 6.5 8 3.5" />
              </svg>
            </button>
            <button type="button" className={styles.tabBtn} title="Starred sessions from every room"
              onClick={() => toggleCollapsed(STARRED_ROOM_ID)}>
              <span className={styles.name}><span className={styles.star} aria-hidden="true">★</span> Starred</span>
              {folded && <span className={styles.foldCount}>{shownStarred.length}</span>}
            </button>
            {!folded && (
              <span className={styles.sessions}>
                {shownStarred.map(d => (
                  <button
                    key={d.id}
                    type="button"
                    className={[
                      styles.session,
                      styles[d.status],
                      selectedSessionId === d.id || selectedSessionId === d.sessionId ? styles.selected : '',
                      menu?.id === d.id ? styles.menuOpen : '',
                      d.tint ? styles.tinted : '',
                    ].filter(Boolean).join(' ')}
                    style={d.tint ? ({ '--tint': d.tint } as React.CSSProperties) : undefined}
                    onClick={() => { endPeek(); openSession(d.roomId, d.sessionId); }}
                    onMouseEnter={(e) => startPeek(e.currentTarget, d.roomId, d.sessionId, d, d.roomName)}
                    onMouseLeave={endPeek}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      openMenu(e.clientX, e.clientY, d.roomId, d);
                    }}
                  >
                    <span className={styles.statusDot} aria-hidden="true" />
                    <MarqueeText className={styles.sessionName} text={d.name} />
                    {d.worktree && <WorktreeTag label={d.worktree} title={`Works in worktree ${d.worktree}`} />}
                    {d.waiting && <span className={styles.viewBadge} data-view-attention title={`${d.waiting} waiting for you in Views`}>{d.waiting}</span>}{d.background && <span className={styles.bgDot} aria-hidden="true" />}<PendingStopPill sessionId={d.sessionId} pending={d.pendingStop} compact />
                    {rowTools(d, d.roomId)}
                  </button>
                ))}
              </span>
            )}
          </div>
        );
      })()}
      {shownTabs.map(t => {
        const hasSessions = showSessions && t.sessions.length > 0;
        const folded = hasSessions && !narrowed && collapsed.has(t.id);
        return (
        <div
          key={t.id}
          data-room-tab={t.id}
          className={[
            styles.tab,
            activeId === t.id ? styles.active : '',
            openRoomId === t.id ? styles.open : '',
            draggedId === t.id ? styles.dragging : '',
            dropTargetId === t.id ? styles.dropTarget : '',
            hasSessions && !folded ? styles.withSessions : '',
          ].filter(Boolean).join(' ')}
          onClick={() => { jump(t.id); onOpenRoom?.(t.id); }}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', t.name);
            setDraggedId(t.id);
          }}
          onDragOver={(e) => {
            if (!draggedId) return; // not one of our tabs
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            setDropTargetId(t.id === draggedId ? null : t.id);
          }}
          onDragLeave={() => setDropTargetId(prev => (prev === t.id ? null : prev))}
          onDrop={(e) => {
            e.preventDefault();
            if (draggedId && draggedId !== t.id) onMove(draggedId, t.id);
            endDrag();
          }}
          onDragEnd={endDrag}
        >
          {hasSessions && (
            <button type="button" className={styles.foldBtn} draggable={false}
              aria-expanded={!folded}
              aria-label={`${folded ? 'Expand' : 'Collapse'} ${t.name}`}
              title={folded ? 'Show sessions' : 'Hide sessions'}
              onClick={e => { e.stopPropagation(); toggleCollapsed(t.id); }}>
              <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
                style={{ transform: folded ? 'rotate(-90deg)' : undefined }}>
                <polyline points="2 3.5 5 6.5 8 3.5" />
              </svg>
            </button>
          )}
          {/* The badge is an overlay, so state changes never shift tab widths. */}
          {/* Name and "+" share a row, so the "+" sits right after the name. */}
          <span className={styles.tabHead}>
          <button type="button" className={styles.tabBtn} title={`${t.cwd}\n${(sessionCounts?.[t.id] ?? rooms.find(r => r.id === t.id)?.sessions.length ?? 0) + (archiveCounts?.[t.id] ?? 0)} sessions total\nDrag to reorder`}>
            <span className={styles.name}>{t.name}</span>
            {folded && <span className={styles.foldCount}>{t.sessions.filter(d => d.status !== 'closed').length}</span>}
          </button>
          {onNewSession && <button type="button" className={styles.newBtn}
            title={`New session in ${t.name}`} aria-label={`New session in ${t.name}`} draggable={false}
            onClick={e => { e.stopPropagation(); onNewSession(t.cwd); }}>
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <path d="M8 3v10M3 8h10" />
            </svg>
          </button>}
          </span>
          {onHide && <button type="button" className={styles.hideBtn}
            title="Hide room" aria-label={`Hide room ${t.name}`} draggable={false}
            onClick={e => { e.stopPropagation(); onHide(t.id, t.cwd); }}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
              <path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" />
              <path d="m2 2 12 12" />
            </svg>
          </button>}
          {hasSessions && !folded && (() => {
            const renderDot = (d: SessionDot) => (
                <React.Fragment key={d.id}>
                <button
                  type="button"
                  className={[
                    styles.session,
                    styles[d.status],
                    selectedSessionId === d.id || selectedSessionId === d.sessionId ? styles.selected : '',
                    menu?.id === d.id ? styles.menuOpen : '',
                    d.tint ? styles.tinted : '',
                  ].filter(Boolean).join(' ')}
                  style={d.tint ? ({ '--tint': d.tint } as React.CSSProperties) : undefined}
                  draggable={false}
                  onClick={(e) => { e.stopPropagation(); endPeek(); openSession(t.id, d.sessionId); }}
                  onMouseEnter={(e) => startPeek(e.currentTarget, t.id, d.sessionId, d)}
                  onMouseLeave={endPeek}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    openMenu(e.clientX, e.clientY, t.id, d);
                  }}
                >
                  <span className={styles.statusDot} aria-hidden="true" />
                  <MarqueeText className={styles.sessionName} text={d.name} />
                  {d.worktree && <WorktreeTag label={d.worktree} title={`Works in worktree ${d.worktree}`} />}
                  {d.waiting && <span className={styles.viewBadge} data-view-attention title={`${d.waiting} waiting for you in Views`}>{d.waiting}</span>}{d.background && <span className={styles.bgDot} aria-hidden="true" />}<PendingStopPill sessionId={d.sessionId} pending={d.pendingStop} compact />
                  {rowTools(d, t.id)}
                </button>
                {d.sources && (
                  <span className={styles.matchSources} aria-label={`Matched in: ${d.sources.map(x => SOURCE_LABEL[x]).join(', ')}`}>
                    {d.sources.map(x => <span key={x} className={styles.matchSource} data-source={x}>{SOURCE_LABEL[x]}</span>)}
                  </span>
                )}
                {d.snippets?.map(sn => (
                  <span
                    key={sn.source}
                    className={styles.matchSnippet}
                    data-source={sn.source}
                    data-match-snippet
                    title={`${SOURCE_LABEL[sn.source]}: ${sn.text}`}
                    onClick={(e) => { e.stopPropagation(); endPeek(); openSession(t.id, d.sessionId); }}
                  >
                    {d.snippets!.length > 1 && <b className={styles.matchSnippetWho}>{SOURCE_LABEL[sn.source]}</b>}
                    <BoldExcerpt text={sn.text} ranges={occurrences(sn.text, matchQuery)} />
                  </span>
                ))}
                </React.Fragment>
            );
            const { loose, groups, inactive } = splitGroups(t.sessions);
            // `builtIn` = the Inactive group: fixed name, no rename; a search opens it.
            const renderGroup = (g: string, label: string, dots: SessionDot[], builtIn = false) => {
                const key = groupKey(t.id, g);
                const gFolded = !narrowed && groupsCollapsed.has(key) && !(builtIn && includeClosed);
                const waiting = dots.some(d => d.status === 'unseen');
                return (
                  <span key={`g:${g}`} className={`${styles.group} ${builtIn ? styles.groupInactive : ''}`} data-group={builtIn ? 'inactive' : g}>
                    {/* Head and "+" share a row, so the "+" sits right after the group name. */}
                    <span className={styles.groupHeadRow}
                      onContextMenu={builtIn && sessionActions?.onDelete ? e => {
                        e.preventDefault();
                        e.stopPropagation();
                        openInactiveMenu(e.clientX, e.clientY, t.id, dots);
                      } : undefined}>
                    {!builtIn && renaming === key ? (
                      <input className={styles.groupRename} autoFocus defaultValue={g} maxLength={40}
                        aria-label={`Rename group ${g}`}
                        onClick={e => e.stopPropagation()}
                        onKeyDown={e => {
                          if (e.key === 'Enter') renameGroupAt(t.id, dots, g, e.currentTarget.value);
                          else if (e.key === 'Escape') setRenaming(null);
                        }}
                        onBlur={e => renameGroupAt(t.id, dots, g, e.currentTarget.value)} />
                    ) : (
                      <button type="button" className={styles.groupHead} draggable={false}
                        aria-expanded={!gFolded}
                        aria-label={`${gFolded ? 'Expand' : 'Collapse'} group ${label}`}
                        title={builtIn ? 'Closed sessions — click one to open it' : `${g} — double-click to rename`}
                        onClick={e => { e.stopPropagation(); toggleGroup(key); }}
                        onDoubleClick={builtIn ? undefined : e => { e.stopPropagation(); setRenaming(key); }}>
                        <svg width="8" height="8" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
                          style={{ transform: gFolded ? 'rotate(-90deg)' : undefined }} aria-hidden="true">
                          <polyline points="2 3.5 5 6.5 8 3.5" />
                        </svg>
                        <span className={styles.groupName}>{label}</span>
                        <span className={styles.groupCount}>{dots.length}</span>
                        {gFolded && waiting && <span className={styles.groupWaiting} aria-label="waiting for input" />}
                      </button>
                    )}
                    {builtIn && sessionActions?.onDelete && (
                      <button type="button" className={`${styles.newBtn} ${styles.groupNewBtn} ${styles.groupMenuBtn}`}
                        title="Delete all inactive sessions (or right-click)" aria-label="Options for group Inactive" draggable={false}
                        aria-haspopup="menu" aria-expanded={inactiveMenu?.roomId === t.id}
                        // Keeps the open menu's outside-click handler from closing it just before this click toggles it.
                        onMouseDown={e => { if (inactiveMenu?.roomId === t.id) e.nativeEvent.stopPropagation(); }}
                        onClick={e => {
                          e.stopPropagation();
                          if (inactiveMenu?.roomId === t.id) { setInactiveMenu(null); return; }
                          const r = e.currentTarget.getBoundingClientRect();
                          openInactiveMenu(r.left, r.bottom + 4, t.id, dots);
                        }}>
                        <svg width="12" height="4" viewBox="0 0 12 4" fill="currentColor" aria-hidden="true">
                          <circle cx="2" cy="2" r="1.3" /><circle cx="6" cy="2" r="1.3" /><circle cx="10" cy="2" r="1.3" />
                        </svg>
                      </button>
                    )}
                    {!builtIn && onNewSession && renaming !== key && (
                      <button type="button" className={`${styles.newBtn} ${styles.groupNewBtn}`}
                        title={`New session in ${g}`} aria-label={`New session in group ${g}`} draggable={false}
                        onClick={e => { e.stopPropagation(); onNewSession(t.cwd, g); }}>
                        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                          <path d="M8 3v10M3 8h10" />
                        </svg>
                      </button>
                    )}
                    </span>
                    {!gFolded && <span className={styles.groupBody}>{dots.map(renderDot)}</span>}
                  </span>
                );
            };
            return (
            <span className={styles.sessions}>
              {loose.map(renderDot)}
              {groups.map(([g, dots]) => renderGroup(g, g, dots))}
              {inactive.length > 0 && (showClosed || includeClosed) && renderGroup(INACTIVE_GROUP, 'Inactive', inactive, true)}
            </span>
            );
          })()}
          {/* The session list already shows who's waiting — the count is redundant. */}
          {t.waiting > 0 && !(hasSessions && !folded) && <span className={styles.badge} title={`${t.waiting} waiting for input`}>{t.waiting > 9 ? '9+' : t.waiting}</span>}
        </div>
        );
      })}
      {inactiveMenu && (
        <InactiveMenu
          key={`${inactiveMenu.roomId}:${inactiveMenu.x}:${inactiveMenu.y}`}
          at={{ x: inactiveMenu.x, y: inactiveMenu.y }}
          items={inactiveMenu.items}
          onDelete={ids => deleteInactive(inactiveMenu.roomId, ids)}
          onDismiss={() => setInactiveMenu(null)}
        />
      )}
      {menu && menuTarget && (() => {
        const { session, room } = menuTarget;
        const id = session.sessionId;
        const live = session.state !== 'closed';
        const isNote = session.sessionType === 'note';
        const isRaw = session.sessionType === 'raw';
        const { onClose, onArchive, onDelete, onClone, onResume } = sessionActions ?? {};
        return (
          <DeskMenu
            key={`${menu.sessionId}:${menu.x}:${menu.y}`}
            at={{ x: menu.x, y: menu.y }}
            onDismiss={() => setMenu(null)}
            confirmDelete
            session={session}
            roomId={room.id}
            roomSessions={room.sessions}
            name={sessionDisplayName(session, customNames[id])}
            sessionRef={formatSessionRef({ name: sessionDisplayName(session, customNames[id]), sessionId: id, overlordId: session.overlordId })}
            onClose={onClose && live ? () => onClose(id) : undefined}
            onArchive={onArchive && !isRaw ? () => onArchive(id) : undefined}
            onDelete={onDelete ? () => onDelete(id) : undefined}
            onClone={onClone && !isRaw && !isNote && session.hasActivity ? () => onClone(id) : undefined}
            onClear={live && !isRaw && !isNote ? () => {
              void fetch(`/api/sessions/${id}/inject`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: '/clear\r' }),
              }).catch(() => {});
            } : undefined}
            onResume={onResume}
          />
        );
      })()}
      {peek && peekSession && createPortal(
        <div className={styles.peek} role="tooltip"
          style={{ top: Math.max(8, Math.min(peek.top, window.innerHeight - 760)), left: peek.left, maxHeight: window.innerHeight - 16, overflow: 'hidden' }}>
          <div className={styles.peekHead}>
            <span className={styles.peekName}>{customNames[peekSession.sessionId] ?? peekSession.proposedName ?? peekSession.slug ?? peekSession.sessionId.slice(0, 8)}</span>
            <span className={styles.peekTime}>{peekAgo(peekSession.lastActivity)}</span>
          </div>
          <div className={styles.peekMeta}>
            {peek.roomName ? `${peek.roomName} · ` : ''}{STATUS_LABEL[peek.status]}{peek.background ? ' · background task running' : ''}
          </div>
          {/* Yours first, then the agent's. When yours is the newest, the
              agent's last message predates it — say so instead of showing it. */}
          {peekSession.lastUserText && (
            <div className={styles.peekPart}>
              <div className={`${styles.peekWho} ${styles.peekWhoYou}`}>You</div>
              <PeekMarkdown text={peekSession.lastUserText} className={`${styles.peekText} ${styles.peekTextYou}`} />
            </div>
          )}
          <div className={styles.peekPart}>
            <div className={styles.peekWho}>Agent</div>
            {(() => {
              const text = peekSession.lastSpeaker === 'user' ? '' : (peekSession.lastAgentText ?? peekSession.lastMessage)?.trim();
              if (!text) return <div className={styles.peekText}><span className={styles.peekPending}>No reply yet.</span></div>;
              // Head and tail of a long reply render apart, so a cut through
              // a list or code fence does not garble the rest.
              const [head, tail] = text.split('\n…\n');
              return tail === undefined
                ? <PeekMarkdown text={head} className={styles.peekText} />
                : <>
                    <PeekMarkdown text={head} className={styles.peekText} />
                    <div className={styles.peekGap} aria-hidden="true">…</div>
                    <PeekMarkdown text={tail} className={styles.peekText} />
                  </>;
            })()}
          </div>
        </div>,
        document.body,
      )}
    </nav>
  );
});

/** Markdown in the hover card (sanitized). */
function PeekMarkdown({ text, className }: { text: string; className: string }) {
  return <div className={`${className} ${styles.peekMd}`} dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />;
}

/** "3 min ago" for the hover card. */
function peekAgo(iso: string | undefined): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
