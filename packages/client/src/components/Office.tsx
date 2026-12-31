import React, { useMemo, useRef, useState, useCallback, useEffect, useLayoutEffect } from 'react';
import ReactDOM from 'react-dom';
import type { OfficeSnapshot, Room as RoomType, Session, SessionProvider } from '../types';
import { Room, OverlordToast } from './Room';
import { ROOM_GRID_ENABLED } from '../config/featureFlags';
import { OverlordLogo } from './OverlordLogo';
import { ScratchpadPopup } from './ScratchpadPopup';
import { useRoomsListOrder } from '../hooks/useRoomsListOrder';
import { expandRoom } from '../hooks/useRoomCollapsed';
import { useRoomHidden, unhideRoom, seedFromServer } from '../hooks/useRoomHidden';
import { HiddenRoomsPill } from './HiddenRoomsPill';
import { RoomTabs, type SessionMenuActions } from './RoomTabs';
import { useMarkSeenOnOpen } from '../hooks/useMarkSeenOnOpen';

const SIDE_TABS_WIDTH_KEY = 'overlord:roomTabsWidth';
/** One chip column: 250px chip + 2 × 12px padding. */
const SIDE_TABS_DEFAULT = 274;
const clampSideTabsWidth = (w: number) => Math.max(180, Math.min(640, Math.round(w)));
import { BtwToastStack, type BtwEntry } from './BtwToast';
import { parseBtwCommand, isBtwDraft } from '../lib/btwCommand';
import { useNotesSummaries, getNoteText } from '../hooks/useNotesSummaries';
import { useConversationMatches } from '../hooks/useConversationMatches';
import { SOURCE_LABEL, SOURCE_ORDER, metadataSources, mergeSources, passesSourceFilter, type MatchSnippet, type SearchSource } from '../lib/searchSources';
import { useStableCallback } from '../hooks/useStableCallback';
import { useSharedValue } from '../hooks/useSharedValue';
import { AgentVoiceToggle } from './AgentVoiceToggle';
import styles from './Office.module.css';

interface OfficeProps {
  snapshot: OfficeSnapshot | null;
  connected: boolean;
  connecting?: boolean;
  onSelectSession: (session: Session, subagentId?: string) => void;
  customNames: Record<string, string>;
  onSpawnSession?: (cwd: string) => void;
  onSpawnDirect?: (cwd: string, name: string, mode: import('../types').TerminalSpawnMode, provider: SessionProvider, group?: string, model?: string) => void;
  onNewTerminalSession?: (cwd: string) => void;

  selectedSessionId?: string | null;
  selectionNonce?: number;
  rightOffset?: number;
  /** Height of the session panel pinned under the header (vertical dock). */
  topOffset?: number;
  onRoomClick?: (roomId: string) => void;
  /** Opens a room's details in the panel (room chip click; never toggles closed). */
  onOpenRoom?: (roomId: string) => void;
  /** Room shown in the panel — Fast session's fallback target. */
  selectedRoomId?: string | null;
  spawnCwd?: string | null;
  onSpawnNameChange?: (name: string) => void;
  onSpawnCommit?: (name: string | null) => void;
  terminalSpawnCwd?: string | null;
  onTerminalSpawnCommit?: (name: string | null) => void;
  onDeleteSession?: (sessionId: string) => void;
  onCloseSession?: (sessionId: string) => void;
  onArchiveSession?: (sessionId: string) => void;
  onOpenArchive?: (entry: import('../types').ArchiveEntry) => void;
  onDeleteArchive?: (sessionId: string) => void;
  onRenameSession?: (sessionId: string, name: string) => void;
  onCloneSession?: (sessionId: string) => void;
  /** The room list's session menu ("⋯" / right-click on a row). */
  sessionActions?: SessionMenuActions;
  isPtySession?: (sessionId: string) => boolean;
  pendingSpawns?: Array<{ id: string; cwd: string; fullName: string; startedAt: number }>;
  /** `cwd` set: the dialog opens fixed to that room's folder. */
  onOpenDirectoryPicker?: (kind?: 'session' | 'note' | 'raw', cwd?: string, group?: string) => void;
  archiveCounts?: Record<string, number>;
  onLogsClick?: () => void;
  onSettingsClick?: () => void;
  onStatsClick?: () => void;
  /** Header "Fast session": quick spawn in the given room and switch to it. */
  onFastSession?: (room: RoomType) => void;
  onOpenAdvancedSearch?: (initialQuery?: string) => void;
  platform?: string;
  /** Header content after the search box (the voice chip). Memoize it in the
   *  parent: Office is memo'd and a fresh element re-renders the whole grid. */
  headerExtra?: React.ReactNode;
  contextPanel?: React.ReactNode;
}

export function HeaderMenu({ onNewSession, onLogs, onSettings, onStats }: { onNewSession?: (kind?: 'session' | 'note' | 'raw') => void; onLogs?: () => void; onSettings?: () => void; onStats?: () => void }) {
  const [open, setOpen] = useState(false);
  const [scratchpadOpen, setScratchpadOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; right: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    function handler(e: MouseEvent) {
      const t = e.target as Node;
      if (ref.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    }
    function onResize() { setOpen(false); }
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') { setOpen(false); btnRef.current?.focus(); } }
    function onScroll(e: Event) { if (!(e.target instanceof Node) || !menuRef.current?.contains(e.target)) setOpen(false); }
    document.addEventListener('mousedown', handler);
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', handler);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);

  // Portaled to <body>: the sticky header's stacking context (z 10) sits below the
  // detail panel (z 101), so a bottom-docked panel would cover an in-header dropdown.
  useLayoutEffect(() => {
    if (!open || !btnRef.current) { setMenuPos(null); return; }
    const r = btnRef.current.getBoundingClientRect();
    setMenuPos({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
  }, [open]);

  return (
    <div ref={ref} className={styles.headerMenu}>
      <button
        ref={btnRef}
        className={styles.headerMenuBtn}
        onClick={() => setOpen(o => !o)}
        title="Menu"
        aria-label="Menu"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <svg width="14" height="12" viewBox="0 0 14 12" fill="currentColor">
          <rect y="0" width="14" height="1.75" rx="0.875" />
          <rect y="5.125" width="14" height="1.75" rx="0.875" />
          <rect y="10.25" width="14" height="1.75" rx="0.875" />
        </svg>
      </button>
      {open && menuPos && ReactDOM.createPortal(
        <div ref={menuRef} className={styles.headerMenuDropdown} style={{ position: 'fixed', top: menuPos.top, right: menuPos.right }} role="menu">
          {onNewSession && (
            <button
              className={styles.headerMenuItem}
              onClick={() => { setOpen(false); onNewSession(); }}
              role="menuitem"
            >
              <span className={styles.headerMenuItemIcon}>+</span>
              <span className={styles.headerMenuItemLabel}>New session</span>
              <span className={styles.headerMenuItemHint}>Pick a directory</span>
            </button>
          )}
          {onNewSession && (['note', 'raw'] as const).map(kind => (
            <button key={kind} className={styles.headerMenuItem} role="menuitem"
              onClick={() => { setOpen(false); onNewSession(kind); }}>
              <span className={styles.headerMenuItemIcon}>{kind === 'note' ? '▤' : '>_'}</span>
              <span className={styles.headerMenuItemLabel}>{kind === 'note' ? 'New note' : 'New shell'}</span>
              <span className={styles.headerMenuItemHint}>Pick a directory</span>
            </button>
          ))}
          <button
            className={styles.headerMenuItem}
            onClick={() => { setOpen(false); setScratchpadOpen(true); }}
            role="menuitem"
            aria-haspopup="dialog"
          >
            <span className={styles.headerMenuItemIcon}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M11.5 1.9l2.6 2.6L5.4 13.2l-3.3.7.7-3.3z" />
                <path d="M9.8 3.6l2.6 2.6" />
              </svg>
            </span>
            <span className={styles.headerMenuItemLabel}>Scratchpad</span>
            <span className={styles.headerMenuItemHint}>Global notes</span>
          </button>
          {onLogs && (
            <button
              className={styles.headerMenuItem}
              onClick={() => { setOpen(false); onLogs(); }}
              role="menuitem"
            >
              <span className={styles.headerMenuItemIcon}>
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 2.5h7L13 5.5v8a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5v-11a.5.5 0 0 1 .5-.5z" />
                  <path d="M10 2.5V5a.5.5 0 0 0 .5.5H13" />
                  <path d="M5.5 8.5h5M5.5 10.75h5M5.5 6.25h2" />
                </svg>
              </span>
              <span className={styles.headerMenuItemLabel}>Logs</span>
              <span className={styles.headerMenuItemHint}>Server events</span>
            </button>
          )}
          {onSettings && (
            <button
              className={styles.headerMenuItem}
              onClick={() => { setOpen(false); onSettings(); }}
              role="menuitem"
            >
              <span className={styles.headerMenuItemIcon}>
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="8" cy="8" r="2" />
                  <path d="M8 1.5v2M8 12.5v2M14.5 8h-2M3.5 8h-2M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4M12.6 12.6l-1.4-1.4M4.8 4.8L3.4 3.4" />
                </svg>
              </span>
              <span className={styles.headerMenuItemLabel}>Settings</span>
              <span className={styles.headerMenuItemHint}>Global options</span>
            </button>
          )}
          {onStats && (
            <button
              className={styles.headerMenuItem}
              onClick={() => { setOpen(false); onStats(); }}
              role="menuitem"
            >
              <span className={styles.headerMenuItemIcon}>
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="1.5" y="9" width="3" height="5.5" rx="0.5" />
                  <rect x="6.5" y="5.5" width="3" height="9" rx="0.5" />
                  <rect x="11.5" y="1.5" width="3" height="13" rx="0.5" />
                </svg>
              </span>
              <span className={styles.headerMenuItemLabel}>Stats</span>
              <span className={styles.headerMenuItemHint}>Session counts</span>
            </button>
          )}
        </div>,
        document.body,
      )}
      <ScratchpadPopup open={scratchpadOpen} onClose={() => setScratchpadOpen(false)} />
    </div>
  );
}

function formatUpdatedAt(updatedAt: string): string {
  try {
    const date = new Date(updatedAt);
    return date.toLocaleTimeString();
  } catch {
    return updatedAt;
  }
}


export const Office = React.memo(function Office({ snapshot, connected, connecting = false, onSelectSession, customNames, onSpawnSession, onSpawnDirect, onNewTerminalSession, selectedSessionId, selectionNonce = 0, rightOffset = 0, topOffset = 0, onRoomClick, onOpenRoom, selectedRoomId, spawnCwd, onSpawnNameChange, onSpawnCommit, terminalSpawnCwd, onTerminalSpawnCommit, onDeleteSession, onCloseSession, onArchiveSession, onOpenArchive, onDeleteArchive, onRenameSession, onCloneSession, isPtySession, pendingSpawns, onOpenDirectoryPicker, onLogsClick, onSettingsClick, onStatsClick, onFastSession, onOpenAdvancedSearch, platform = 'darwin', headerExtra, archiveCounts, contextPanel, sessionActions }: OfficeProps) {
  const rooms = snapshot?.rooms ?? [];
  // Room of the session open in the panel — where "Fast session" spawns.
  // Falls back to the selected room, so a room whose sessions are all closed
  // can still get a fresh one.
  const fastRoom = useMemo(() => {
    const bySession = selectedSessionId
      ? snapshot?.rooms.find(r => r.sessions.some(s => s.overlordId === selectedSessionId || s.sessionId === selectedSessionId))
      : undefined;
    return bySession ?? (selectedRoomId ? snapshot?.rooms.find(r => r.id === selectedRoomId) : undefined);
  }, [snapshot?.rooms, selectedSessionId, selectedRoomId]);
  useMarkSeenOnOpen(rooms, selectedSessionId);
  // App passes plain (re-created every render) handlers; stable wrappers keep the
  // memo'd Room from re-rendering on every snapshot tick. Not isPtySession: it is
  // already a useCallback whose identity changes exactly when the PTY set does.
  const roomOnSpawnSession = useStableCallback(onSpawnSession);
  const roomOnSpawnDirect = useStableCallback(onSpawnDirect);
  const roomOnNewTerminalSession = useStableCallback(onNewTerminalSession);
  const roomOnRoomClick = useStableCallback(onRoomClick);
  const tabsOnOpenRoom = useStableCallback(onOpenRoom);
  const tabsOnNewSession = useStableCallback(
    onOpenDirectoryPicker ? (cwd: string, group?: string) => onOpenDirectoryPicker('session', cwd, group) : undefined,
  );
  const menuOnClose = useStableCallback(sessionActions?.onClose);
  const menuOnArchive = useStableCallback(sessionActions?.onArchive);
  const menuOnDelete = useStableCallback(sessionActions?.onDelete);
  const menuOnClone = useStableCallback(sessionActions?.onClone);
  const menuOnResume = useStableCallback(sessionActions?.onResume);
  const tabsSessionActions = useMemo<SessionMenuActions>(
    () => ({ onClose: menuOnClose, onArchive: menuOnArchive, onDelete: menuOnDelete, onClone: menuOnClone, onResume: menuOnResume }),
    [menuOnClose, menuOnArchive, menuOnDelete, menuOnClone, menuOnResume],
  );
  const roomOnSpawnNameChange = useStableCallback(onSpawnNameChange);
  const roomOnSpawnCommit = useStableCallback(onSpawnCommit);
  const roomOnTerminalSpawnCommit = useStableCallback(onTerminalSpawnCommit);
  const roomOnDeleteSession = useStableCallback(onDeleteSession);
  const roomOnCloseSession = useStableCallback(onCloseSession);
  const roomOnArchiveSession = useStableCallback(onArchiveSession);
  const roomOnOpenArchive = useStableCallback(onOpenArchive);
  const roomOnDeleteArchive = useStableCallback(onDeleteArchive);
  const roomOnRenameSession = useStableCallback(onRenameSession);
  const roomOnCloneSession = useStableCallback(onCloneSession);
  // App rebuilds the name map on every snapshot; keep the ref while content is equal.
  const roomCustomNames = useSharedValue(customNames);
  const pendingSpawnsByCwd = useMemo(() => {
    const map = new Map<string, NonNullable<typeof pendingSpawns>>();
    for (const p of pendingSpawns ?? []) {
      const list = map.get(p.cwd);
      if (list) list.push(p); else map.set(p.cwd, [p]);
    }
    return map;
  }, [pendingSpawns]);
  const { sortRooms, registerRooms, moveRoom } = useRoomsListOrder();
  const notesSummaries = useNotesSummaries();
  const [searchQuery, setSearchQuery] = useState('');
  // A `/btw …` draft must not filter the grid — the box doubles as a command line.
  const filterQuery = isBtwDraft(searchQuery) ? '' : searchQuery;
  // Where the query must match (title, ticket, your text, ...); none picked is anywhere.
  const [pickedSources, setPickedSources] = useState<SearchSource[]>([]);
  useEffect(() => { if (!filterQuery.trim()) setPickedSources([]); }, [filterQuery]);
  const [btwEntries, setBtwEntries] = useState<BtwEntry[]>([]);
  const btwSeq = useRef(0);
  const dismissBtw = useCallback((id: number) => {
    setBtwEntries(prev => prev.filter(e => e.id !== id));
  }, []);
  const askBtw = useCallback((question: string) => {
    const id = ++btwSeq.current;
    setBtwEntries(prev => [...prev, { id, question }]);
    const settle = (patch: Partial<BtwEntry>) =>
      setBtwEntries(prev => prev.map(e => (e.id === id ? { ...e, ...patch } : e)));
    fetch('/api/btw', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: question }),
    })
      .then(async r => {
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(typeof data.error === 'string' ? data.error : `HTTP ${r.status}`);
        settle({ answer: typeof data.answer === 'string' && data.answer ? data.answer : '(empty reply)' });
      })
      .catch((err: Error) => settle({ error: err.message || 'request failed' }));
  }, []);

  const jiraMeta = snapshot?.jiraMeta;
  // Conversation text (you / agent / tool calls) is searched on the server.
  const conversation = useConversationMatches(filterQuery);
  /** Where the query matched in this session, in display order. Empty for a
   *  match on the name or last message only. */
  const sourcesOf = useCallback((s: Session, room: RoomType, q: string): SearchSource[] =>
    mergeSources(conversation.sources[s.sessionId] ?? [], metadataSources(s, room, q, {
      jiraMeta,
      noteText: getNoteText,
      title: x => customNames[x.sessionId] ?? x.proposedName ?? x.slug,
    })),
  [conversation.sources, jiraMeta, customNames]);
  const sessionMatches = useCallback((s: Session, q: string): boolean => {
    const displayName = customNames[s.sessionId] ?? s.proposedName ?? s.slug ?? '';
    const fields: (string | undefined)[] = [
      displayName,
      s.lastMessage,
      notesSummaries.get(s.sessionId),
      ...(s.subagents ?? []).flatMap(a => [a.agentType, a.description, a.lastActivity]),
      ...(s.jiraKeys ?? []).flatMap(k => {
        const meta = jiraMeta?.[k];
        return [k, meta?.title, meta?.type, meta?.status];
      }),
    ];
    return fields.some(f => typeof f === 'string' && f.toLowerCase().includes(q));
  }, [customNames, notesSummaries, jiraMeta]);

  const { map: hiddenMap, hide, unhide, unhideAll } = useRoomHidden();

  // A search can surface a session in a hidden room; opening it brings the
  // room back, with a toast saying so.
  const [unhiddenRoom, setUnhiddenRoom] = useState<string | null>(null);
  const clearUnhiddenRoom = useCallback(() => setUnhiddenRoom(null), []);
  const roomOnSelectSession = useStableCallback((session: Session, subagentId?: string) => {
    if (filterQuery.trim()) {
      const room = rooms.find(r => hiddenMap[r.id] && r.sessions.some(s => s.sessionId === session.sessionId));
      if (room) {
        unhide(room.id, room.cwd);
        setUnhiddenRoom(room.name);
      }
    }
    onSelectSession(session, subagentId);
  });

  // Merge server-persisted hidden rooms into the local store (once per page
  // load) so hidden state survives fresh browsers and cleared localStorage.
  useEffect(() => {
    seedFromServer(rooms);
  }, [rooms]);

  // Shared: the active-only / search filters copy rooms, which would defeat Room's memo.
  const matchedRooms = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    let filtered = rooms.filter(room => room.sessions.length > 0);
    // Hidden rooms leave the grid — except while a search is active, where a
    // match must surface regardless (the room gets a "hidden" badge instead).
    if (!q) {
      filtered = filtered.filter(room => !hiddenMap[room.id]);
    }
    if (q) {
      filtered = filtered
        .map(room => {
          const roomFields: (string | undefined)[] = [
            room.name,
            room.cwd,
            room.gitBranch,
            room.pullRequest?.title,
            room.pullRequest ? `#${room.pullRequest.number}` : undefined,
          ];
          if (roomFields.some(f => typeof f === 'string' && f.toLowerCase().includes(q))) return room;
          const sessions = room.sessions.filter(s => sessionMatches(s, q) || sourcesOf(s, room, q).length > 0);
          return sessions.length > 0 ? { ...room, sessions } : null;
        })
        .filter((r): r is NonNullable<typeof r> => r !== null);
    }
    return filtered;
  }, [rooms, filterQuery, sessionMatches, sourcesOf, hiddenMap]);

  // How many matched sessions each source has, for its chip; null when no search is active.
  const sourceCounts = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return null;
    const out: Partial<Record<SearchSource, number>> = {};
    for (const room of matchedRooms)
      for (const s of room.sessions) for (const src of sourcesOf(s, room, q)) out[src] = (out[src] ?? 0) + 1;
    return out;
  }, [matchedRooms, filterQuery, sourcesOf]);

  // Shared: the active-only / search filters copy rooms, which would defeat Room's memo.
  const visibleRooms = useSharedValue(useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q || pickedSources.length === 0) return sortRooms(matchedRooms);
    const picked = matchedRooms
      .map(room => {
        const sessions = room.sessions.filter(s => passesSourceFilter(sourcesOf(s, room, q), pickedSources));
        return sessions.length > 0 ? { ...room, sessions } : null;
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);
    return sortRooms(picked);
  }, [matchedRooms, sortRooms, filterQuery, pickedSources, sourcesOf]));

  // Source labels for the room list; null when no search is active.
  const matchSources = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return null;
    const out: Record<string, SearchSource[]> = {};
    for (const room of visibleRooms) {
      for (const s of room.sessions) {
        const src = sourcesOf(s, room, q);
        if (src.length) out[s.sessionId] = src;
      }
    }
    return out;
  }, [visibleRooms, filterQuery, sourcesOf]);

  // The text around the match, under the labels: for the picked conversation
  // sources, or the first one that matched when no chip is picked.
  const matchSnippets = useMemo(() => {
    if (!matchSources) return null;
    const out: Record<string, MatchSnippet[]> = {};
    for (const [sid, sources] of Object.entries(matchSources)) {
      const texts = conversation.snippets[sid];
      if (!texts) continue;
      const found = sources.flatMap(src => {
        const text = src === 'you' || src === 'agent' || src === 'tool' ? texts[src] : undefined;
        return text ? [{ source: src, text }] : [];
      });
      const shown = pickedSources.length ? found.filter(x => pickedSources.includes(x.source)) : found.slice(0, 1);
      if (shown.length) out[sid] = shown;
    }
    return out;
  }, [matchSources, conversation.snippets, pickedSources]);

  // `hiddenRooms` drives the pill list (session-less rooms have nothing to show).
  // `allHiddenRooms` is what "Show all" must operate on: unhideAll only clears the
  // server flag for rooms it is handed, so omitting session-less ones left them
  // hidden on disk and they came back on the next reload.
  const { hiddenRooms, allHiddenRooms, hiddenAttentionCount } = useMemo(() => {
    const all = rooms.filter(r => hiddenMap[r.id]);
    const hr = all.filter(r => r.sessions.length > 0);
    const n = hr.reduce(
      (acc, r) => acc + r.sessions.filter(s => s.state === 'waiting' && s.review == null).length,
      0,
    );
    return { hiddenRooms: hr, allHiddenRooms: all, hiddenAttentionCount: n };
  }, [rooms, hiddenMap]);

  // Register any room IDs not yet in persisted order (side-effect free from render)
  useEffect(() => {
    registerRooms(visibleRooms.map(r => r.id));
  }, [visibleRooms, registerRooms]);

  // Scroll the selected worker's desk into view whenever selection changes
  // (e.g. clicking an agent icon in the DetailPanel, search, or task list).
  // Rooms are read via a ref so snapshot ticks don't re-trigger the scroll.
  const roomsRef = useRef(rooms);
  roomsRef.current = rooms;
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ROOM_GRID_ENABLED || !selectedSessionId) return;
    const GAP = 12;
    // Content-space top/bottom of an element inside the scroll container.
    const span = (container: HTMLElement, el: Element) => {
      const base = container.getBoundingClientRect().top - container.scrollTop;
      const r = el.getBoundingClientRect();
      return { top: r.top - base, bottom: r.bottom - base };
    };
    const scrollToDesk = () => {
      const container = contentRef.current;
      const sel = CSS.escape(selectedSessionId);
      const desk = document.querySelector(`[data-desk-ovr="${sel}"], [data-desk-sid="${sel}"]`);
      if (desk && container) {
        // Room title at the top of the view; if that leaves the desk cut off at
        // the bottom, scroll just far enough for the desk to fit.
        const roomEl = desk.closest('[data-room-id]');
        const d = span(container, desk);
        let top = (roomEl ? span(container, roomEl).top : d.top) - GAP;
        if (d.bottom + GAP > top + container.clientHeight) {
          top = Math.min(d.top - GAP, d.bottom + GAP - container.clientHeight);
        }
        container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
        return;
      }
      // Desk not rendered — the room is collapsed or hidden. Unhide + expand so
      // the worker is actually reachable, then fall back to the room card for
      // this pass; the 260ms retry below lands on the now-mounted desk.
      const room = roomsRef.current.find(r =>
        r.sessions.some(s => s.overlordId === selectedSessionId || s.sessionId === selectedSessionId)
      );
      if (!room) return;
      unhideRoom(room.id, room.cwd);
      expandRoom(room.id);
      const roomEl = document.querySelector(`[data-room-id="${CSS.escape(room.id)}"]`);
      if (roomEl && container) {
        container.scrollTo({ top: Math.max(0, span(container, roomEl).top - GAP), behavior: 'smooth' });
      }
    };
    const raf = requestAnimationFrame(scrollToDesk);
    // The detail panel's 200ms width transition reflows the grid — scroll again after it settles
    const timer = setTimeout(scrollToDesk, 260);
    return () => { cancelAnimationFrame(raf); clearTimeout(timer); };
  }, [selectedSessionId, selectionNonce]);

  const hasRooms = visibleRooms.length > 0;

  const roomTabs = (hasRooms || rooms.some(r => r.sessions.some(s => s.starred))) && (
    <RoomTabs
      rooms={visibleRooms}
      allRooms={rooms}
      archiveCounts={archiveCounts}
      sessionCounts={Object.fromEntries(rooms.map(r => [r.id, r.sessions.length]))}
      onHide={hide}
      onNewSession={tabsOnNewSession}
      scrollRef={contentRef}
      onMove={moveRoom}
      showSessions={snapshot?.settings?.showRoomTabSessions !== false}
      includeClosed={filterQuery.trim().length > 0}
      matchSources={matchSources}
      matchSnippets={matchSnippets}
      matchQuery={filterQuery.trim()}
      customNames={roomCustomNames}
      selectedSessionId={selectedSessionId}
      onSelectSession={roomOnSelectSession}
      openRoomId={fastRoom?.id ?? null}
      onOpenRoom={tabsOnOpenRoom}
      sessionActions={tabsSessionActions}
      side
      filterExtra={
        <HiddenRoomsPill
          hiddenRooms={hiddenRooms}
          attentionCount={hiddenAttentionCount}
          onUnhide={unhide}
          onUnhideAll={() => unhideAll(allHiddenRooms)}
          align="left"
          chip
        />
      }
    />
  );

  // The chip column's width is dragged from its right edge and remembered per
  // browser.
  const [sideTabsWidth, setSideTabsWidth] = useState<number>(() => {
    try {
      const saved = parseInt(localStorage.getItem(SIDE_TABS_WIDTH_KEY) ?? '', 10);
      return Number.isFinite(saved) ? clampSideTabsWidth(saved) : SIDE_TABS_DEFAULT;
    } catch {
      return SIDE_TABS_DEFAULT;
    }
  });
  const onSideTabsResizeStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = sideTabsWidth;
    let width = startW;
    const onMove = (ev: PointerEvent) => {
      width = clampSideTabsWidth(startW + ev.clientX - startX);
      setSideTabsWidth(width);
    };
    const onUp = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      try { localStorage.setItem(SIDE_TABS_WIDTH_KEY, String(width)); } catch { /* storage blocked */ }
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  }, [sideTabsWidth]);

  const filterActive = filterQuery.trim().length > 0;
  const matchedAgents = useMemo(
    () => visibleRooms.reduce((n, r) => n + r.sessions.length, 0),
    [visibleRooms],
  );
  // Sits beside the room chips so a forgotten search box can't silently hide rooms.
  const filterBar = filterActive && (
    <div className={styles.filterBar} role="status">
      <span className={styles.filterBarDot} aria-hidden="true" />
      <span className={styles.filterBarLabel}>Filter active</span>
      <span className={styles.filterBarQuery}>“{filterQuery.trim()}”</span>
      <span className={styles.filterBarCount}>
        {visibleRooms.length} {visibleRooms.length === 1 ? 'room' : 'rooms'} · {matchedAgents} {matchedAgents === 1 ? 'agent' : 'agents'}
        {conversation.pending && <span className={styles.filterBarPending}> · searching conversations…</span>}
      </span>
      <button type="button" className={styles.filterBarClear} onClick={() => setSearchQuery('')}>
        Clear
      </button>
      {sourceCounts && (
        <div className={styles.filterSources} role="group" aria-label="Match in">
          <span className={styles.filterSourcesLabel}>in</span>
          {SOURCE_ORDER.filter(src => sourceCounts[src] || pickedSources.includes(src)).map(src => {
            const on = pickedSources.includes(src);
            return (
              <button
                key={src}
                type="button"
                aria-pressed={on}
                data-source={src}
                className={`${styles.filterSource} ${on ? styles.filterSourceOn : ''}`}
                title={on ? 'Click to drop this filter' : `Only sessions where the query is in: ${SOURCE_LABEL[src]}`}
                onClick={() => setPickedSources(p => (on ? p.filter(x => x !== src) : [...p, src]))}
              >
                {SOURCE_LABEL[src]} <b>{sourceCounts[src] ?? 0}</b>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );

  const docked = ROOM_GRID_ENABLED && topOffset > 0;
  const sideTabs = (filterBar || roomTabs) && (
    <div className={styles.sideTabs} style={{ width: sideTabsWidth }}>
      {filterBar}
      {roomTabs}
      <div
        className={styles.sideTabsResize}
        onPointerDown={onSideTabsResizeStart}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize room list"
        title="Drag to resize"
      />
    </div>
  );
  // The bottom-docked session panel is position:fixed outside this tree; it
  // reads the chip column's width to sit right of it.
  const sideTabsBesidePanel = (docked || !ROOM_GRID_ENABLED) && !!sideTabs;
  useEffect(() => {
    const root = document.documentElement.style;
    if (sideTabsBesidePanel) root.setProperty('--side-tabs-width', `${sideTabsWidth}px`);
    else root.removeProperty('--side-tabs-width');
    return () => { root.removeProperty('--side-tabs-width'); };
  }, [sideTabsBesidePanel, sideTabsWidth]);

  return (
    <div className={styles.office} style={{ paddingRight: rightOffset, transition: 'padding-right 200ms ease' }}>
      <header className={styles.header}>
        <OverlordLogo />
        <div className={styles.searchWrap}>
        <input
          type="text"
          className={`${styles.searchInput} ${isBtwDraft(searchQuery) ? styles.searchInputBtw : filterActive ? styles.searchInputActive : ''}`}
          placeholder="Search agents, JIRA tickets…  ·  /btw ask a quick question"
          title="Filter rooms and agents. Type /btw <question> + Enter to ask the internal agent; the answer pops up as a toast."
          value={searchQuery}
          onChange={e => setSearchQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Escape') { setSearchQuery(''); (e.currentTarget as HTMLInputElement).blur(); return; }
            if (e.key === 'Enter') {
              const question = parseBtwCommand(searchQuery);
              if (question) { e.preventDefault(); askBtw(question); setSearchQuery(''); return; }
              const q = searchQuery.trim();
              if (!q || !onOpenAdvancedSearch) return;
              // Enter hands the query over to advanced search and clears the inline filter.
              e.preventDefault();
              setSearchQuery('');
              (e.currentTarget as HTMLInputElement).blur();
              onOpenAdvancedSearch(q);
            }
          }}
        />
        {searchQuery && (
          <button
            type="button"
            className={styles.searchClear}
            onClick={e => {
              setSearchQuery('');
              (e.currentTarget.previousElementSibling as HTMLInputElement | null)?.focus();
            }}
            title="Clear search"
            aria-label="Clear search"
          >
            <svg viewBox="0 0 12 12" width="10" height="10" fill="none">
              <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        )}
        {filterActive && onOpenAdvancedSearch && (
          <button
            className={styles.searchAdvanced}
            onClick={() => {
              const query = searchQuery.trim();
              setSearchQuery('');
              onOpenAdvancedSearch(query);
            }}
            title="Advanced search across all rooms (Enter)"
            aria-label="Advanced search"
          >
            <svg viewBox="0 0 16 16" fill="none" width="14" height="14">
              <circle cx="6.5" cy="6.5" r="4.5" stroke="currentColor" strokeWidth="1.6" />
              <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              <path d="M4.5 6.5h4M6.5 4.5v4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
          </button>
        )}
        </div>
        {/* One voice pill: mic (headerExtra) on the left, agents' voice on the right. */}
        <div className={styles.voicePill} data-has-mic={headerExtra ? '' : undefined}>
          {headerExtra}
          <AgentVoiceToggle muted={!!snapshot?.settings?.agentSpeechMuted} className={styles.voiceBtn} />
        </div>
        {/* Lives beside the Active filter in the side list; here only without it. */}
        {!roomTabs && (
          <HiddenRoomsPill
            hiddenRooms={hiddenRooms}
            attentionCount={hiddenAttentionCount}
            onUnhide={unhide}
            onUnhideAll={() => unhideAll(allHiddenRooms)}
          />
        )}
        {onFastSession && (
          <button
            className={styles.advSearchBtn}
            onClick={() => { if (fastRoom) onFastSession(fastRoom); }}
            disabled={!fastRoom}
            title={fastRoom ? `Fast session in ${fastRoom.name} — quick spawn and switch to it` : 'Fast session — open a session or select a room first; it spawns in that room'}
            aria-label="Fast session"
          >
            <svg viewBox="0 0 16 16" fill="none" width="14" height="14">
              <path d="M4 2.5v6M1 5.5h6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              <path d="M11.5 3L8.5 9h3.5L10 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}
        <HeaderMenu
          onNewSession={onOpenDirectoryPicker}
          onLogs={onLogsClick}
          onSettings={onSettingsClick}
          onStats={onStatsClick}
        />
      </header>
      {/* Vertical dock: the session panel is pinned under the header with the
          room chips on its left (the panel reads --side-tabs-width); rooms
          below at full width. */}
      <div className={styles.panelSpacer} style={{ height: ROOM_GRID_ENABLED ? topOffset : 0 }}>
        {docked && sideTabs}
      </div>
      {/* Horizontal layout: the room chips are a column left of the rooms. */}
      <div className={styles.body}>
      {(!ROOM_GRID_ENABLED || !docked) && sideTabs}
      <div ref={contentRef} className={styles.content}
        style={!ROOM_GRID_ENABLED && topOffset > 0 ? { marginTop: topOffset } : undefined}>
        {!ROOM_GRID_ENABLED ? (
          contextPanel
        ) : !hasRooms ? (
          <div className={styles.empty}>
            {connecting ? (
              <>
                <span className={styles.emptyText}>Connecting to server</span>
                <span className={styles.cursor} aria-hidden="true">_</span>
              </>
            ) : hiddenRooms.length > 0 && !filterQuery.trim() ? (
              <>
                <span className={styles.emptyText}>All rooms hidden</span>
                <button className={styles.emptyShowAll} onClick={() => unhideAll(allHiddenRooms)}>Show all</button>
              </>
            ) : (
              <>
                <span className={styles.emptyText}>No active sessions</span>
                <span className={styles.cursor} aria-hidden="true">_</span>
              </>
            )}
          </div>
        ) : (
          <div className={styles.grid}>
            {visibleRooms.map((room) => (
              <div
                key={room.id}
                data-room-id={room.id}
                className={styles.roomWrapper}
              >
                <Room
                  room={room}
                  onSelectSession={roomOnSelectSession}
                  customNames={roomCustomNames}
                  onSpawnSession={roomOnSpawnSession}
                  onSpawnDirect={roomOnSpawnDirect}
                  onNewTerminalSession={roomOnNewTerminalSession}
                  selectedSessionId={selectedSessionId}
                  onRoomClick={roomOnRoomClick}
                  isSpawning={spawnCwd === room.cwd}
                  onSpawnNameChange={roomOnSpawnNameChange}
                  onSpawnCommit={roomOnSpawnCommit}
                  terminalSpawnCwd={terminalSpawnCwd}
                  onTerminalSpawnCommit={roomOnTerminalSpawnCommit}
                  onDeleteSession={roomOnDeleteSession}
                  onCloseSession={roomOnCloseSession}
                  onArchiveSession={roomOnArchiveSession}
                  onOpenArchive={roomOnOpenArchive}
                  onDeleteArchive={roomOnDeleteArchive}
                  onRenameSession={roomOnRenameSession}
                  onCloneSession={roomOnCloneSession}
                  isPtySession={isPtySession}
                  pendingSpawns={pendingSpawnsByCwd.get(room.cwd)}
                  platform={platform}
                  searchRevealed={filterQuery.trim().length > 0 && !!hiddenMap[room.id]}
                />
              </div>
            ))}
          </div>
        )}
      </div>
      </div>

      <div className={styles.statusBar}>
        <span className={`${styles.statusIndicator} ${connected ? styles.connected : styles.reconnecting}`} />
        <span className={styles.statusText}>
          {connected ? 'Connected' : 'Reconnecting...'}
        </span>
        {snapshot?.updatedAt && (
          <span className={styles.timestamp}>
            &nbsp;&bull;&nbsp;{formatUpdatedAt(snapshot.updatedAt)}
          </span>
        )}
      </div>
      <BtwToastStack entries={btwEntries} onDismiss={dismissBtw} />
      {unhiddenRoom && (
        <OverlordToast
          message={`Room "${unhiddenRoom}" is no longer hidden`}
          accent="rgba(212,175,55,0.35)"
          icon={<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#d4af37" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></svg>}
          onDone={clearUnhiddenRoom}
        />
      )}
    </div>
  );
});
