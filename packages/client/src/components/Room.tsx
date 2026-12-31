import React, { useState, useEffect, useRef, useMemo, memo } from 'react';
import ReactDOM from 'react-dom';
import type { Room as RoomType, Session, SessionProvider, TerminalSpawnMode, ArchiveEntry } from '../types';
import { getLaunchInfo } from '../types';
import { formatSessionRef, sessionDisplayName } from '../lib/sessionRef';
import { WorkerGroup } from './WorkerGroup';
import { DeskMenu } from './DeskMenu';
import { WorkerArtifactPill } from './WorkerArtifactPill';
import { SessionCommands } from './SessionCommands';
import styles from './Room.module.css';
import { SpawnDialog } from './SpawnDialog';
import { useRoomOrder } from '../hooks/useRoomOrder';
import { useRoomCollapsed } from '../hooks/useRoomCollapsed';
import { useRoomHidden } from '../hooks/useRoomHidden';
import { openRoomTab } from '../lib/roomPanelTab';
import { REVEAL_ROOM_FILE_EVENT } from './RoomFilesPanel';
import { orderKey, sortRoomSessions } from '../lib/roomSessionOrder';
import { putGroup, splitDeskSections } from '../lib/sessionGroups';
import { GitBranchBadge } from './GitBranchBadge';
import { ArchiveStatsTooltip } from './ArchiveStatsTooltip';
import { BulkPurge } from './BulkPurge';
import { DEFAULT_PURGE_DAYS, selectOldArchives } from '../lib/olderThan';
import { ROOM_PREFIX_ENABLED } from '../config/featureFlags';
import { useDeskResize } from '../hooks/useDeskResize';
import { spanPx, rowsForPx, DESK_CELL_W, DESK_CELL_H } from '../lib/deskGrid';
import { pickSessionName, resolveQuickSpawn, useSpawnDefault } from './quickSpawn';

function lightenHsl(color: string, amount: number): string {
  const m = color.match(/hsl\(\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%\s*\)/);
  if (!m) return color;
  const h = parseFloat(m[1]);
  const s = parseFloat(m[2]);
  const l = Math.min(100, parseFloat(m[3]) + amount);
  return `hsl(${h}, ${s}%, ${l}%)`;
}

function ArchiveAvatar({ color, keyId }: { color: string; keyId: string }) {
  const base = lightenHsl(color, 0);
  const hi = lightenHsl(base, 25);
  const gradId = `archgrad-${keyId}`;
  return (
    <svg width="18" height="20" viewBox="0 0 40 44" xmlns="http://www.w3.org/2000/svg" style={{ flexShrink: 0, opacity: 0.75 }}>
      <defs>
        <linearGradient id={gradId} x1="0%" y1="0%" x2="60%" y2="100%">
          <stop offset="0%" stopColor={hi} />
          <stop offset="100%" stopColor={base} />
        </linearGradient>
      </defs>
      <circle cx="20" cy="10" r="9" fill={`url(#${gradId})`} />
      <circle cx="16.5" cy="9.5" r="1.7" fill="rgba(0,0,0,0.55)" />
      <circle cx="23.5" cy="9.5" r="1.7" fill="rgba(0,0,0,0.55)" />
      <rect x="11" y="21" width="18" height="18" rx="3" fill={`url(#${gradId})`} />
    </svg>
  );
}

function extractFirstLine(content: string): string {
  const raw = content.split('\n')[0] ?? '';
  return raw.replace(/^[#>*\-_`~\s]+/, '').trim();
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function formatArchiveEntryTime(archivedAt: string): string {
  const d = new Date(archivedAt);
  const today0 = startOfDay(new Date());
  const y0 = today0 - 86_400_000;
  const t = d.getTime();
  const hm = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (t >= today0) return hm;
  if (t >= y0) return `yesterday ${hm}`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function groupArchiveByTime(entries: ArchiveEntry[]): Array<{ label: string; entries: ArchiveEntry[] }> {
  const now = new Date();
  const today0 = startOfDay(now);
  const y0 = today0 - 86_400_000;
  const d2 = today0 - 2 * 86_400_000;
  const week0 = today0 - 7 * 86_400_000;
  const month0 = today0 - 30 * 86_400_000;

  const buckets: Record<string, ArchiveEntry[]> = {
    Today: [], Yesterday: [], '2 days ago': [],
    'Earlier this week': [], 'This month': [], Older: [],
  };
  const order = ['Today', 'Yesterday', '2 days ago', 'Earlier this week', 'This month', 'Older'];

  const sorted = [...entries].sort((a, b) =>
    new Date(b.archivedAt).getTime() - new Date(a.archivedAt).getTime()
  );
  for (const e of sorted) {
    const t = new Date(e.archivedAt).getTime();
    const key = t >= today0 ? 'Today'
      : t >= y0 ? 'Yesterday'
      : t >= d2 ? '2 days ago'
      : t >= week0 ? 'Earlier this week'
      : t >= month0 ? 'This month'
      : 'Older';
    buckets[key].push(e);
  }
  return order.filter(k => buckets[k].length > 0).map(label => ({ label, entries: buckets[label] }));
}



export function OverlordToast({ message, icon, accent, onDone }: { message: string; icon: React.ReactNode; accent: string; onDone: () => void }) {
  useEffect(() => {
    const t = setTimeout(onDone, 2500);
    return () => clearTimeout(t);
  }, [onDone]);

  return ReactDOM.createPortal(
    <div
      onClick={onDone}
      style={{
        position: 'fixed', top: 16, right: 16,
        background: '#2a2a3d', border: `1px solid ${accent}`,
        borderRadius: 9, padding: '10px 16px',
        display: 'flex', alignItems: 'center', gap: 10,
        boxShadow: '0 6px 24px rgba(0,0,0,0.6)',
        fontFamily: "'Inter',system-ui,sans-serif", fontSize: 13,
        color: 'rgba(255,255,255,0.92)', zIndex: 10000,
        cursor: 'pointer', animation: 'toastIn 0.15s ease',
      }}
    >
      {icon}
      <span>{message}</span>
    </div>,
    document.body
  );
}

function CommandCopiedToast({ onDone }: { onDone: () => void }) {
  return (
    <OverlordToast
      message="Command copied — paste in your terminal"
      accent="rgba(212,175,55,0.35)"
      icon={<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#22c55e" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>}
      onDone={onDone}
    />
  );
}


interface RoomProps {
  room: RoomType;

  onSelectSession: (session: Session, subagentId?: string) => void;
  customNames: Record<string, string>;
  onSpawnSession?: (cwd: string) => void;
  onSpawnDirect?: (cwd: string, name: string, mode: TerminalSpawnMode, provider: SessionProvider, group?: string, model?: string) => void;
  selectedSessionId?: string | null;
  onRoomClick?: (roomId: string) => void;
  isSpawning?: boolean;
  onSpawnNameChange?: (name: string) => void;
  onSpawnCommit?: (name: string | null) => void;
  onDeleteSession?: (sessionId: string) => void;
  onCloseSession?: (sessionId: string) => void;
  onArchiveSession?: (sessionId: string) => void;
  onOpenArchive?: (entry: ArchiveEntry) => void;
  onDeleteArchive?: (sessionId: string) => void;
  onRenameSession?: (sessionId: string, newName: string) => void;
  onCloneSession?: (sessionId: string) => void;
  onNewTerminalSession?: (cwd: string, mode?: TerminalSpawnMode) => void;
  terminalSpawnCwd?: string | null;
  onTerminalSpawnCommit?: (name: string | null) => void;
  isPtySession?: (sessionId: string) => boolean;
  pendingSpawns?: Array<{ id: string; cwd: string; fullName: string; startedAt: number }>;
  platform?: string;
  /** True when this room is hidden but rendered because it matches an active search. */
  searchRevealed?: boolean;
  /** Inside the room panel: no card frame, no title (the panel shows both) —
   *  only the spawn actions stay, right-aligned above the desks. */
  bare?: boolean;
  /** With `bare`: 'archive' shows only the archive list (the panel's Archive
   *  tab); 'desks' only the live sessions. */
  view?: 'desks' | 'archive';
}

function SpawningDesk({ name }: { name: string }) {
  return (
    <div className={`${styles.desk} ${styles.deskSpawning}`} aria-busy="true">
      <div className={styles.deskInfo}>
        <div className={styles.deskTimeLabel}>spawning</div>
      </div>
      <div className={styles.spawningWorker}>
        <svg
          width="48"
          height="63"
          viewBox="0 0 40 52"
          xmlns="http://www.w3.org/2000/svg"
          className={styles.spawningSvg}
        >
          <defs>
            <linearGradient id={`spawn-grad-${name}`} x1="0%" y1="0%" x2="60%" y2="100%">
              <stop offset="0%" stopColor="rgba(212,175,55,0.55)" />
              <stop offset="100%" stopColor="rgba(212,175,55,0.18)" />
            </linearGradient>
          </defs>
          <circle cx="20" cy="12" r="10" fill={`url(#spawn-grad-${name})`} />
          <rect x="10" y="24" width="20" height="22" rx="3" fill={`url(#spawn-grad-${name})`} />
          <rect x="2" y="24" width="7" height="14" rx="2" fill="rgba(212,175,55,0.22)" />
          <rect x="31" y="24" width="7" height="14" rx="2" fill="rgba(212,175,55,0.22)" />
          <rect x="11" y="46" width="7" height="6" rx="2" fill="rgba(212,175,55,0.22)" />
          <rect x="22" y="46" width="7" height="6" rx="2" fill="rgba(212,175,55,0.22)" />
        </svg>
        <span className={styles.spawningLabel}>{name}</span>
        <span className={styles.spawningHint}>
          <span className={styles.spawningDot} />
          <span className={styles.spawningDot} />
          <span className={styles.spawningDot} />
        </span>
      </div>
    </div>
  );
}

/** ▾ next to the spawn buttons: non-session items (note, plain shell). */
function RoomNewMenu({ onNewNote, onNewShell }: { onNewNote: () => void; onNewShell: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handler(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') setOpen(false); }
    document.addEventListener('mousedown', handler);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const pick = (fn: () => void) => (e: React.MouseEvent) => { e.stopPropagation(); setOpen(false); fn(); };

  return (
    <div ref={ref} className={styles.newMenuWrap}>
      <button
        className={`${styles.spawnButton} ${open ? styles.spawnButtonOpen : ''}`}
        onClick={(e) => { e.stopPropagation(); setOpen(o => !o); }}
        data-tooltip="New note or shell"
        data-tooltip-dir="down"
        data-tooltip-align="right"
        aria-label="New note or shell"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.5 4l2.5 2.5L7.5 4" />
        </svg>
      </button>
      {open && (
        <div className={styles.newMenu} role="menu">
          <button className={styles.newMenuItem} role="menuitem" onClick={pick(onNewNote)}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3.5 1.8h6l3 3v9.4h-9z M9.5 1.8v3h3 M5.5 8.5h5 M5.5 11h3.5" />
            </svg>
            New note
          </button>
          <button className={styles.newMenuItem} role="menuitem" onClick={pick(onNewShell)}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <rect x="1.8" y="2.5" width="12.4" height="11" rx="1.6" />
              <path d="M4.5 6.5l2 1.8-2 1.8 M8 10.5h3.5" />
            </svg>
            New shell
          </button>
        </div>
      )}
    </div>
  );
}

function SpawnMenu({ cwd, onSpawnEmbedded, onSpawnTerminal, platform = 'darwin' }: { cwd: string; onSpawnEmbedded: () => void; onSpawnTerminal?: (mode?: TerminalSpawnMode) => void; platform?: string }) {
  const [open, setOpen] = useState(false);
  const ref = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (!open) return;
    function handler(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  const itemStyle: React.CSSProperties = {
    display: 'block', width: '100%', padding: '8px 14px',
    background: 'none', border: 'none', color: 'rgba(255,255,255,0.7)',
    fontSize: 13, textAlign: 'left', cursor: 'pointer', borderRadius: 6,
    whiteSpace: 'nowrap',
  };

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button
        className={styles.spawnButton}
        onClick={(e) => { e.stopPropagation(); setOpen(o => !o); }}
        title={`New Claude session in ${cwd}`}
        aria-label="New session menu"
      >
        +
      </button>
      {open && (
        <div style={{
          position: 'absolute', top: '100%', left: 0, marginTop: 4,
          background: '#1e1e2e', border: '1px solid rgba(255,255,255,0.1)',
          borderRadius: 8, padding: 4, boxShadow: '0 8px 32px rgba(0,0,0,0.4)',
          zIndex: 100, minWidth: 180,
        }}>
          <button
            style={itemStyle}
            onClick={() => { setOpen(false); onSpawnEmbedded(); }}
            onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(212,175,55,0.1)'; e.currentTarget.style.color = '#d4af37'; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = 'rgba(255,255,255,0.7)'; }}
          >New Overlord Session</button>
          {onSpawnTerminal && (<>
            <button
              style={itemStyle}
              onClick={() => { setOpen(false); onSpawnTerminal('bridge'); }}
              onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(212,175,55,0.1)'; e.currentTarget.style.color = '#d4af37'; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = 'rgba(255,255,255,0.7)'; }}
            >{platform === 'win32' ? 'New Terminal (bridge)' : 'New Terminal.app (bridge)'}</button>
            <button
              style={itemStyle}
              onClick={() => { setOpen(false); onSpawnTerminal('plain'); }}
              onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(212,175,55,0.1)'; e.currentTarget.style.color = '#d4af37'; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = 'rgba(255,255,255,0.7)'; }}
            >{platform === 'win32' ? 'New Terminal (direct)' : 'New Terminal.app (direct)'}</button>
          </>)}
        </div>
      )}
    </div>
  );
}

// memo: snapshots reuse unchanged room objects (shareSnapshot), so an idle room
// skips the per-tick re-render. Its own 30s tick keeps the age labels fresh.
export const Room = memo(function Room({ room, onSelectSession, customNames, onSpawnSession, onSpawnDirect, selectedSessionId, onRoomClick, isSpawning, onSpawnNameChange, onSpawnCommit, onDeleteSession, onCloseSession, onArchiveSession, onOpenArchive, onDeleteArchive, onRenameSession, onCloneSession, onNewTerminalSession, terminalSpawnCwd, onTerminalSpawnCommit, isPtySession, pendingSpawns, platform = 'darwin', searchRevealed = false, bare = false, view = 'desks' }: RoomProps) {
  const [, setTick] = useState(0);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [spawnName, setSpawnName] = useState('');
  const [terminalSpawnName, setTerminalSpawnName] = useState('');
  const [terminalMode, setTerminalMode] = useState<TerminalSpawnMode>('bridge');
  const [showSpawnPanel, setShowSpawnPanel] = useState(false);
  const [spawnPanelName, setSpawnPanelName] = useState('');
  const [namePrefix, setNamePrefix] = useState('');
  const spawnDefault = useSpawnDefault();
  const [showCopyToast, setShowCopyToast] = useState(false);
  const [clearToast, setClearToast] = useState<'sent' | 'error' | null>(null);
  const [archiveEntries, setArchiveEntries] = useState<ArchiveEntry[]>([]);
  const [archiveExpanded, setArchiveExpanded] = useState(false);
  const [confirmDeleteArchiveId, setConfirmDeleteArchiveId] = useState<string | null>(null);
  const [archivePurgeDays, setArchivePurgeDays] = useState<number>(DEFAULT_PURGE_DAYS);
  // Archived sessions nobody opened for that long (notes excluded) — see selectOldArchives.
  const oldArchiveIds = React.useMemo(
    () => selectOldArchives(archiveEntries, archivePurgeDays).map(e => e.sessionId),
    [archiveEntries, archivePurgeDays],
  );

  const fetchArchive = React.useCallback(() => {
    fetch(`/api/archive/by-room/${encodeURIComponent(room.id)}`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then(json => setArchiveEntries(Array.isArray(json.entries) ? json.entries : []))
      .catch(() => { /* ignore */ });
  }, [room.id]);

  useEffect(() => { fetchArchive(); }, [fetchArchive]);

  useEffect(() => {
    function onChange(ev: Event) {
      const detail = (ev as CustomEvent).detail as { roomId?: string } | undefined;
      if (!detail?.roomId || detail.roomId === room.id) fetchArchive();
    }
    window.addEventListener('archive:changed', onChange);
    return () => window.removeEventListener('archive:changed', onChange);
  }, [fetchArchive, room.id]);

  const handleArchive = onArchiveSession ? (sessionId: string) => {
    onArchiveSession(sessionId);
    setTimeout(fetchArchive, 500);
  } : undefined;
  const { getOrder, setOrder } = useRoomOrder();
  const { isCollapsed, toggle } = useRoomCollapsed();
  const collapsed = isCollapsed(room.id);
  const { isHidden, hide, unhide } = useRoomHidden();
  const hidden = isHidden(room.id);
  const roomRef = useRef<HTMLDivElement>(null);

  // "Show in Files" from a chat file link: open this room's panel on the Files
  // tab. RoomFilesPanel itself selects the file.
  useEffect(() => {
    const onReveal = (ev: Event) => {
      if ((ev as CustomEvent<{ cwd: string }>).detail?.cwd !== room.cwd) return;
      openRoomTab(room.id, 'files');
    };
    window.addEventListener(REVEAL_ROOM_FILE_EVENT, onReveal);
    return () => window.removeEventListener(REVEAL_ROOM_FILE_EVENT, onReveal);
  }, [room.cwd, room.id]);

  const isTerminalSpawning = terminalSpawnCwd === room.cwd;

  function getNextName(prefix: string, separator: string = '+'): string {
    return pickSessionName(room, customNames, prefix, separator);
  }

  // Use room.id as the stable key for localStorage
  const roomKey = room.id;

  useEffect(() => {
    const id = setInterval(() => setTick(t => t + 1), 30000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/room-config?cwd=${encodeURIComponent(room.cwd)}`)
      .then(r => r.ok ? r.json() as Promise<{ prefix: string }> : null)
      .then(cfg => {
        if (!cancelled && cfg) setNamePrefix(ROOM_PREFIX_ENABLED ? (cfg.prefix ?? '') : '');
      })
      .catch(() => { /* ignore */ });
    return () => { cancelled = true; };
  }, [room.cwd]);

  const spawnInputRef = useRef<HTMLInputElement>(null);
  const deskResize = useDeskResize();
  const terminalSpawnInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (isSpawning) {
      const name = getNextName('OVERLORD');
      setSpawnName(name);
      onSpawnNameChange?.(name);
      setTimeout(() => { spawnInputRef.current?.focus(); spawnInputRef.current?.select(); }, 50);
    } else {
      setSpawnName('');
    }
  }, [isSpawning]);

  useEffect(() => {
    if (isTerminalSpawning) {
      const prefix = terminalMode === 'bridge' ? 'BRIDGE' : 'DIRECT';
      const sep = terminalMode === 'bridge' ? '+' : '*';
      const name = getNextName(prefix, sep);
      setTerminalSpawnName(name);
      setTimeout(() => { terminalSpawnInputRef.current?.focus(); terminalSpawnInputRef.current?.select(); }, 50);
    } else {
      setTerminalSpawnName('');
    }
  }, [isTerminalSpawning, terminalMode]);

  function handleSpawn(e: React.MouseEvent) {
    e.stopPropagation();
    if (onSpawnSession) {
      onSpawnSession(room.cwd);
    }
  }

  // Build sorted sessions list respecting custom order.
  const sortedSessions = useMemo(
    () => sortRoomSessions(room.sessions, getOrder(roomKey)),
    [room.sessions, getOrder, roomKey],
  );
  // Each session group is its own desk row; ungrouped desks lead.
  const deskSections = useMemo(() => splitDeskSections(sortedSessions), [sortedSessions]);

  const handleDrop = (targetId: string) => {
    if (!draggedId || draggedId === targetId) return;
    // Dropping on a desk in another group files the dragged session there.
    const dragged = sortedSessions.find(x => orderKey(x) === draggedId);
    const target = sortedSessions.find(x => orderKey(x) === targetId);
    if (dragged && target && (dragged.group ?? null) !== (target.group ?? null)) {
      void putGroup(dragged.sessionId, target.group ?? null);
    }
    const currentOrder = sortedSessions.map(orderKey);
    const fromIdx = currentOrder.indexOf(draggedId);
    const toIdx = currentOrder.indexOf(targetId);
    const newOrder = [...currentOrder];
    newOrder.splice(fromIdx, 1);
    newOrder.splice(toIdx, 0, draggedId);
    setOrder(roomKey, newOrder);
    setDraggedId(null);
    setDragOverId(null);
  };

  // Compute state counts for collapsed summary.
  // Reviewed waiting sessions are silenced (read) — they don't
  // contribute to the waiting chip.
  const stateCounts = room.sessions.reduce<Record<string, number>>((acc, s) => {
    if (s.state === 'waiting' && s.review != null) return acc;
    acc[s.state] = (acc[s.state] ?? 0) + 1;
    return acc;
  }, {});

  return (
    <div ref={roomRef} className={`${styles.room} ${collapsed && !bare ? styles.roomCollapsed : ''} ${bare ? styles.roomBare : ''}`}>
      {/* Bare (room panel): no title bar — new session / quick spawn / note /
          shell live in the header (⚡ and the global menu, which defaults to
          the current room). */}
      {!bare && <div className={styles.titleBar}>
        {!bare && <>
        <button
          className={styles.collapseBtn}
          onClick={() => toggle(room.id)}
          data-tooltip={collapsed ? 'Expand room' : 'Collapse room'}
          data-tooltip-dir="down"
        >
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
            style={{ transform: collapsed ? 'rotate(-90deg)' : 'rotate(0deg)', transition: 'transform 0.2s' }}>
            <polyline points="2 3 5 6 8 3" />
          </svg>
        </button>
        <button
          className={`${styles.hideBtn} ${hidden ? styles.hideBtnActive : ''}`}
          onClick={() => (hidden ? unhide(room.id, room.cwd) : hide(room.id, room.cwd))}
          data-tooltip={hidden ? 'Show room' : 'Hide room'}
          data-tooltip-dir="down"
          aria-label={hidden ? 'Show room' : 'Hide room'}
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" />
            <circle cx="8" cy="8" r="1.8" />
            {hidden && <line x1="2.5" y1="2.5" x2="13.5" y2="13.5" />}
          </svg>
        </button>
        <div className={styles.roomNameStack}>
          <div className={styles.roomTitleRow}>
            <button
              className={styles.filesButton}
              onClick={(e) => {
                e.stopPropagation();
                openRoomTab(room.id, 'files');
              }}
              data-tooltip="Browse files"
              data-tooltip-dir="down"
              aria-label="Browse files"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
                <path d="M1.5 4.5c0-.6.4-1 1-1h3.6l1.5 1.5h5.9c.6 0 1 .4 1 1v6.5c0 .6-.4 1-1 1h-11c-.6 0-1-.4-1-1z" />
              </svg>
            </button>
            <span
              className={`${styles.roomName} ${onRoomClick ? styles.roomNameClickable : ''}`}
              onClick={onRoomClick ? (e) => { e.stopPropagation(); onRoomClick(room.id); } : undefined}
              role={onRoomClick ? 'button' : undefined}
              tabIndex={onRoomClick ? 0 : undefined}
              onKeyDown={onRoomClick ? (e) => { if (e.key === 'Enter') onRoomClick(room.id); } : undefined}
              title={onRoomClick ? room.cwd : undefined}
            >
              {room.name}
            </span>
          </div>
          {(() => {
            const firstLine = room.description ? extractFirstLine(room.description) : '';
            if (!firstLine) return null;
            return (
              <span className={styles.roomDescription} title={room.description}>{firstLine}</span>
            );
          })()}
        </div>
        {searchRevealed && (
          <span
            className={styles.hiddenBadge}
            data-tooltip="This room is hidden — shown because it matches your search"
            data-tooltip-dir="down"
          >hidden</span>
        )}
        {collapsed && (
          <div className={styles.collapsedChips}>
            {(['working', 'thinking', 'waiting', 'closed'] as const).map(state => {
              const count = stateCounts[state];
              if (!count) return null;
              return (
                <span key={state} className={`${styles.stateChip} ${styles[`stateChip_${state}`]}`} data-tooltip={`${count} ${state}`}>
                  {count}
                </span>
              );
            })}
          </div>
        )}
        </>}
        <div className={styles.titleSpacer} />
        {!bare && room.gitBranch && (
          <GitBranchBadge
            branch={room.gitBranch}
            cwd={room.cwd}
            gitWarning={room.gitWarning}
            pullRequest={room.pullRequest}
            gitAhead={room.gitAhead}
          />
        )}
        {onSpawnDirect && (
          <button
            className={styles.spawnButton}
            onClick={async (e) => {
              e.stopPropagation();
              if (showSpawnPanel) { setShowSpawnPanel(false); return; }
              const baseName = getNextName('');
              if (ROOM_PREFIX_ENABLED) {
                try {
                  const r = await fetch(`/api/room-config?cwd=${encodeURIComponent(room.cwd)}`);
                  if (r.ok) {
                    const cfg = await r.json() as { prefix?: string };
                    setNamePrefix(cfg.prefix ?? '');
                  }
                } catch { /* fall back to cached namePrefix */ }
              }
              setSpawnPanelName(baseName);
              setShowSpawnPanel(true);
            }}
            data-tooltip="New session — choose name &amp; mode"
            data-tooltip-dir="down"
            data-tooltip-align="right"
            aria-label="New session"
          >+</button>
        )}
        {onSpawnDirect && room.sessions.length > 0 && (
          <button
            className={styles.quickSpawnButton}
            onClick={async (e) => {
              e.stopPropagation();
              const baseName = getNextName('');
              const { prefix, mode, provider } = await resolveQuickSpawn(room.cwd, namePrefix);
              setNamePrefix(prefix);
              onSpawnDirect(room.cwd, prefix + baseName, mode, provider);
            }}
            data-tooltip={`Quick spawn — default (${spawnDefault.provider}, ${spawnDefault.mode === 'embedded' ? 'Overlord' : spawnDefault.mode})`}
            data-tooltip-dir="down"
            data-tooltip-align="right"
            aria-label="Quick spawn"
          >
            <span>+</span>
            <svg width="7" height="9" viewBox="0 0 8 11" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ marginLeft: 1, flexShrink: 0, alignSelf: 'flex-end', marginBottom: 2 }}>
              <path d="M6 1L3.5 5.5h3L2 10" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </button>
        )}
        {onSpawnDirect && (
          // Notes and shells skip room-config: they must not become the quick-spawn default.
          <RoomNewMenu
            onNewNote={() => onSpawnDirect(room.cwd, '', 'note', 'claude')}
            onNewShell={() => onSpawnDirect(room.cwd, namePrefix + getNextName(''), 'raw', 'claude')}
          />
        )}
      </div>}
      {showSpawnPanel && onSpawnDirect && (
        <SpawnDialog
          open
          fixedCwd={room.cwd}
          suggestedName={spawnPanelName}
          initialPrefix={namePrefix}
          // Spawning does not touch the global default — only the dialog's toggle does.
          onSpawn={(cwd, fullName, mode, provider, prefix, model) => {
            if (ROOM_PREFIX_ENABLED) {
              fetch('/api/room-config', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cwd: room.cwd, prefix }),
              }).catch(() => {});
            }
            setNamePrefix(prefix);
            onSpawnDirect(cwd, fullName, mode, provider, undefined, model);
            setShowSpawnPanel(false);
          }}
          onClose={() => setShowSpawnPanel(false)}
          onCopyAndClose={() => setShowCopyToast(true)}
          onPrefixSaved={(p) => setNamePrefix(p)}
        />
      )}
      {showCopyToast && <CommandCopiedToast onDone={() => setShowCopyToast(false)} />}
      {clearToast === 'sent' && (
        <OverlordToast
          message="/clear sent — conversation will reset shortly"
          accent="rgba(212,175,55,0.35)"
          icon={<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#22c55e" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>}
          onDone={() => setClearToast(null)}
        />
      )}
      {clearToast === 'error' && (
        <OverlordToast
          message="Clear failed — session may be busy or inaccessible"
          accent="rgba(239,68,68,0.4)"
          icon={<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#ef4444" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>}
          onDone={() => setClearToast(null)}
        />
      )}
      {(bare ? view === 'desks' : !collapsed) && <div className={styles.deskSections} ref={deskResize.desksRef}>
        {deskSections.map(section => (section.group === null && section.sessions.length === 0 && !pendingSpawns?.length) ? null : (
        <div key={section.group ?? '\u0000'} className={styles.deskSection} data-desk-group={section.group ?? undefined}>
        {section.group !== null && (
          <div className={styles.deskGroupHead}>
            <span className={styles.deskGroupName}>{section.group}</span>
            <span className={styles.deskGroupCount}>{section.sessions.length}</span>
          </div>
        )}
        <div className={styles.desks}>
        {section.sessions.map((session) => {
          const isSelected = session.overlordId === selectedSessionId || session.sessionId === selectedSessionId;
          const sessionOrderKey = orderKey(session);
          const isDragging = draggedId === sessionOrderKey;
          const isDragOver = dragOverId === sessionOrderKey && draggedId !== sessionOrderKey;
          const isNote = session.sessionType === 'note';
          const span = deskResize.spanOf(session);
          const ghostSpan = deskResize.ghost?.sessionId === session.sessionId ? deskResize.ghost.span : null;
          const clipped = deskResize.isClipped(session);
          return (
            <div
              key={session.sessionId}
              data-desk-ovr={session.overlordId ?? undefined}
              data-desk-sid={session.sessionId}
              className={[
                styles.desk,
                isSelected ? styles.deskSelected : '',
                isDragging ? styles.dragging : '',
                isDragOver ? styles.dragOver : '',
                ghostSpan ? styles.deskResizing : '',
                clipped ? styles.deskClipped : '',
              ].filter(Boolean).join(' ')}
              style={{ gridColumn: span.w > 1 ? `span ${span.w}` : undefined, gridRow: `span ${rowsForPx(deskResize.heightOf(session))}` }}
              draggable={!deskResize.resizing}
              onDragStart={() => setDraggedId(sessionOrderKey)}
              onDragOver={(e) => { e.preventDefault(); setDragOverId(sessionOrderKey); }}
              onDrop={(e) => { e.preventDefault(); handleDrop(sessionOrderKey); }}
              onDragEnd={() => { setDraggedId(null); setDragOverId(null); }}
              onClick={(e) => {
                // Empty card space selects too. Controls handle their own clicks;
                // portaled menus bubble here through React but aren't in the DOM subtree.
                const target = e.target as HTMLElement;
                if (!e.currentTarget.contains(target)) return;
                if (target.closest('button, a, input, textarea, select, [role="button"], [role="menu"]')) return;
                if (window.getSelection()?.toString()) return;
                onSelectSession(session);
              }}
            >
              <span className={styles.dragHandle} aria-hidden="true">⠿</span>
              <div className={styles.deskInfo}>
                {(() => {
                  const launch = getLaunchInfo(session, isPtySession?.(session.overlordId ?? session.sessionId));
                  // Overlord-spawned is the default — no chip for it, only for other launch types.
                  const showLaunchBadge = launch.category !== 'pty';
                  if (!showLaunchBadge && session.provider !== 'codex' && session.provider !== 'opencode' && session.provider !== 'antigravity') return null;
                  return (
                    <div className={styles.deskLaunchRow}>
                      {showLaunchBadge && (
                        <span className={styles.deskLaunchBadge} data-category={launch.category}>{launch.name}</span>
                      )}
                      {session.provider === 'codex' && (
                        <span className={styles.deskLaunchBadge} data-category="codex">Codex</span>
                      )}
                      {session.provider === 'opencode' && (
                        <span className={styles.deskLaunchBadge} data-category="opencode">OpenCode</span>
                      )}
                      {session.provider === 'antigravity' && (
                        <span className={styles.deskLaunchBadge} data-category="antigravity">Antigravity</span>
                      )}
                    </div>
                  );
                })()}
              </div>
              {onDeleteSession && (
                <DeskMenu
                  onDelete={() => onDeleteSession(session.sessionId)}
                  onClone={onCloneSession && session.hasActivity ? () => onCloneSession(session.sessionId) : undefined}
                  onClear={session.state !== 'closed' && !isNote ? () => {
                    fetch(`/api/sessions/${session.sessionId}/inject`, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ text: '/clear\r' }),
                    }).then(r => {
                      setClearToast(r.ok ? 'sent' : 'error');
                    }).catch(() => setClearToast('error'));
                  } : undefined}
                  onClose={onCloseSession && session.state !== 'closed' ? () => onCloseSession(session.sessionId) : undefined}
                  onArchive={handleArchive ? () => handleArchive(session.sessionId) : undefined}
                  session={session}
                  roomId={room.id}
                  roomSessions={room.sessions}
                  name={sessionDisplayName(session, customNames[session.sessionId])}
                  sessionRef={formatSessionRef({ name: sessionDisplayName(session, customNames[session.sessionId]), sessionId: session.sessionId, overlordId: session.overlordId })}
                />
              )}
              {/* Plan rides the card's top-right controls, left of the burger. */}
              {session.latestPlan && (
                <div className={`${styles.deskPlan} ${onDeleteSession ? styles.deskPlanBesideMenu : ''}`}>
                  <WorkerArtifactPill
                    artifactId={session.latestPlan.artifactId}
                    title={session.latestPlan.title ?? 'Plan'}
                    planStatus={session.latestPlan.status as 'draft' | 'active' | 'done' | 'archived'}
                    timestamp={session.latestPlan.updatedAt}
                  />
                </div>
              )}
              <div className={styles.deskBody}>
                <div ref={deskResize.bodyRef(session.sessionId)}>
                <WorkerGroup session={session} spanW={span.w} spanH={span.h} onSelectSession={onSelectSession} customName={customNames[session.sessionId]} teamLeadName={session.teamLeadSessionId ? customNames[session.teamLeadSessionId] : undefined} onDeleteSession={onDeleteSession} onRename={onRenameSession} />
                </div>
              </div>
              {clipped && (
                <button
                  type="button"
                  className={styles.moreHint}
                  title="Show everything — grow the card to fit"
                  aria-label="Expand card to fit its content"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => { e.stopPropagation(); deskResize.expand(session); }}
                >⋯</button>
              )}
              <span
                className={styles.resizeGrip}
                title="Drag to resize · double-click to auto-size"
                aria-label="Resize card"
                {...deskResize.gripProps(session)}
              />
              {ghostSpan && (
                <div
                  className={styles.resizeGhost}
                  style={{ width: spanPx(ghostSpan.w, DESK_CELL_W), height: spanPx(ghostSpan.h, DESK_CELL_H) }}
                >
                  <span className={styles.resizeGhostLabel}>{ghostSpan.w} × {ghostSpan.h}</span>
                </div>
              )}
            </div>
          );
        })}
        {section.group === null && pendingSpawns?.map(p => (
          <SpawningDesk key={p.id} name={p.fullName} />
        ))}
        </div>
        </div>
        ))}
      </div>}
      {bare && view === 'archive' && archiveEntries.length === 0 && (
        <div className={styles.archiveEmpty}>No archived sessions</div>
      )}
      {(bare ? view === 'archive' : !collapsed) && archiveEntries.length > 0 && (
        <div className={styles.archiveFooter}>
          {!bare && <button
            type="button"
            className={styles.archivePill}
            onClick={() => setArchiveExpanded(v => !v)}
            aria-expanded={archiveExpanded}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
              style={{ transform: archiveExpanded ? 'rotate(0deg)' : 'rotate(-90deg)', transition: 'transform 0.2s' }}>
              <polyline points="2 3 5 6 8 3" />
            </svg>
            <span>Archive</span>
            <span className={styles.archiveCount}>{archiveEntries.length}</span>
          </button>}
          {bare && (
            <div className={styles.archiveBulkBar}>
              <span className={styles.archiveBulkTitle}>Archive</span>
              <span className={styles.archiveBulkCount}>{archiveEntries.length}</span>
              <BulkPurge
                ids={oldArchiveIds}
                days={archivePurgeDays}
                onDaysChange={setArchivePurgeDays}
                noun={['session', 'sessions']}
                staleVerb="not opened"
                deleteUrl={id => `/api/archive/${encodeURIComponent(id)}`}
                onDone={fetchArchive}
              />
            </div>
          )}
          {(archiveExpanded || bare) && (
            <ul className={styles.archiveList}>
              {groupArchiveByTime(archiveEntries).flatMap(group => [
                <li key={`__group__${group.label}`} className={styles.archiveGroupLabel}>{group.label}</li>,
                ...group.entries.map(entry => {
                const avatarColor = entry.color ?? 'hsl(30, 75%, 55%)';
                const prLabel = entry.pullRequest ? `#${entry.pullRequest.number}` : null;
                const branchLabel = entry.gitBranch ?? null;
                return (
                  <li key={entry.sessionId} className={styles.archiveEntryRow}>
                    <button
                      type="button"
                      className={styles.archiveEntry}
                      onClick={() => onOpenArchive?.(entry)}
                      title={new Date(entry.archivedAt).toLocaleString()}
                    >
                      <ArchiveAvatar color={avatarColor} keyId={entry.sessionId} />
                      <div className={styles.archiveEntryBody}>
                        <div className={styles.archiveEntryTopRow}>
                          <span className={styles.archiveEntryName}>{entry.name}</span>
                          {(branchLabel || prLabel) && (
                            <span className={styles.archiveEntryBranch}>
                              {branchLabel && (
                                <span className={styles.archiveEntryBranchText}>
                                  <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" style={{ flexShrink: 0 }}>
                                    <circle cx="5" cy="4" r="1.6" />
                                    <circle cx="5" cy="12" r="1.6" />
                                    <circle cx="12" cy="8" r="1.6" />
                                    <path d="M5 5.6v4.8M6.5 12h2a2 2 0 0 0 2-2V9.6" strokeLinecap="round" />
                                  </svg>
                                  {branchLabel}
                                </span>
                              )}
                              {prLabel && (
                                <span
                                  className={styles.archiveEntryPr}
                                  data-state={entry.pullRequest!.isDraft && entry.pullRequest!.state === 'OPEN' ? 'DRAFT' : entry.pullRequest!.state}
                                  title={`${entry.pullRequest!.title} — ${entry.pullRequest!.isDraft && entry.pullRequest!.state === 'OPEN' ? 'draft' : entry.pullRequest!.state.toLowerCase()}`}
                                >{prLabel}</span>
                              )}
                            </span>
                          )}
                          <span className={styles.archiveEntryTime}>
                            {formatArchiveEntryTime(entry.archivedAt)}
                          </span>
                          <ArchiveStatsTooltip sessionId={entry.sessionId} />
                        </div>
                        {entry.intent && (
                          <div className={styles.archiveEntryIntent}>{entry.intent}</div>
                        )}
                        {entry.lastMessage && (
                          <div className={styles.archiveEntryDesc}>{entry.lastMessage}</div>
                        )}
                        {entry.notes && (
                          <div className={styles.archiveEntryNotes}>{entry.notes}</div>
                        )}
                      </div>
                    </button>
                    {onDeleteArchive && (confirmDeleteArchiveId === entry.sessionId ? (
                      <span className={styles.archiveDeleteConfirm}>
                        <button
                          type="button"
                          className={styles.archiveDeleteConfirmBtn}
                          title="Delete permanently — cannot be undone"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDeleteArchiveId(null);
                            onDeleteArchive(entry.sessionId);
                          }}
                        >✓</button>
                        <button
                          type="button"
                          className={styles.archiveDeleteCancelBtn}
                          title="Cancel"
                          onClick={(e) => { e.stopPropagation(); setConfirmDeleteArchiveId(null); }}
                        >✕</button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className={styles.archiveDeleteBtn}
                        title="Delete archived session permanently"
                        onClick={(e) => { e.stopPropagation(); setConfirmDeleteArchiveId(entry.sessionId); }}
                      >
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M2.5 4h11M6 4V2.7h4V4M5 4l.6 9a1 1 0 0 0 1 .95h2.8a1 1 0 0 0 1-.95L11 4M6.7 6.8v4.5M9.3 6.8v4.5" />
                        </svg>
                      </button>
                    ))}
                  </li>
                );
              })
              ])}
            </ul>
          )}
        </div>
      )}
    </div>
  );
});
