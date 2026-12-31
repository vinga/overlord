import React, { useState } from 'react';
import ReactDOM from 'react-dom';
import type { Session } from '../types';
import { ColorPicker } from './ColorPicker';
import { putSessionColor, putSessionIcon } from '../lib/sessionAppearance';
import { fetchShellHistoryLines, trimShellHistory, SHELL_HISTORY_KEEP_LINES } from '../lib/shellHistory';
import { fetchTrimPreview, trimConversation, trimItemText, TRIM_DAYS, type TrimDays, type TrimPreview } from '../lib/conversationTrim';
import { groupNames, putGroup, renameGroup } from '../lib/sessionGroups';
import { putStar } from '../lib/sessionStar';
import { continueSession } from '../lib/sessionContinuation';
import { MergeSessionPicker } from './MergeSessionPicker';
import { TakeOverPicker } from './TakeOverPicker';

/** Session menu — shared by the desk card (Room), the panel headers and the
 *  room list's rows. With `at` it has no button of its own: it is open from the
 *  start at that point, and `onDismiss` tells the owner to unmount it. */
export function DeskMenu({ onDelete, onClone, onClear, onResume, onArchive, onClose, onNewSession, onPresent, getConversationText, name, sessionRef, session, roomId, roomSessions, anchorStyle, buttonSize = 22, at, onDismiss, confirmDelete = false }: {
  onDelete?: () => void; onClone?: () => void; onClear?: () => void; onArchive?: () => void; onClose?: () => void;
  /** Starts the session again after "Clear older than…" stopped it. Without it
   *  the items show for closed sessions only. */
  onResume?: (sessionId: string, cwd: string) => void;
  /** Adds a "New session here" item: quick spawn in the same room (detail panel only). */
  onNewSession?: () => void;
  /** Conversation-only presentation view; omitted for notes and shells. */
  onPresent?: () => void;
  /** Adds a "Copy conversation" item (detail panel only). */
  getConversationText?: () => string;
  /** Shown at the top of the menu: the row or selection behind it can change while it is open. */
  name: string;
  sessionRef: string; session: Session;
  /** The session's room — enables the "Group" item (file under / rename a group). */
  roomId?: string; roomSessions?: Session[];
  /** Wrapper position; defaults to the desk card's top-right corner. */
  anchorStyle?: React.CSSProperties;
  buttonSize?: number;
  /** Viewport point to open at (a right-click, or under a row's "⋯"). */
  at?: { x: number; y: number };
  onDismiss?: () => void;
  /** Delete asks for a second click. */
  confirmDelete?: boolean;
}) {
  const [open, setOpen] = useState(!!at);
  const [deleteArmed, setDeleteArmed] = useState(false);
  React.useEffect(() => { if (!open) setDeleteArmed(false); }, [open]);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const burgerRef = React.useRef<HTMLButtonElement>(null);
  const pointRef = React.useRef<HTMLSpanElement>(null);
  // The colour picker opens from this menu, so the owner must keep it mounted until both are shut.
  const dismissed = !!at && !open && !appearanceOpen;
  const onDismissRef = React.useRef(onDismiss);
  onDismissRef.current = onDismiss;
  React.useEffect(() => { if (dismissed) onDismissRef.current?.(); }, [dismissed]);
  const [copied, setCopied] = useState<'ref' | 'conv' | null>(null);
  const ref = React.useRef<HTMLDivElement>(null);
  const menuRef = React.useRef<HTMLDivElement>(null);
  const [menuPos, setMenuPos] = useState<{ top?: number; bottom?: number; left?: number; right?: number } | null>(null);
  const copiedTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const isRaw = session.sessionType === 'raw';
  const [continueView, setContinueView] = useState(false);
  const [mergeView, setMergeView] = useState(false);
  const [takeOverView, setTakeOverView] = useState(false);
  React.useEffect(() => { if (!open) { setMergeView(false); setTakeOverView(false); } }, [open]);
  const [continuing, setContinuing] = useState(false);
  const continuingRef = React.useRef(false);
  const [continueError, setContinueError] = useState<string | null>(null);
  React.useEffect(() => { if (!open) { setContinueView(false); setContinueError(null); } }, [open]);
  const continueWith = async (provider: 'claude' | 'codex' | 'antigravity', claudeAuthMode?: 'subscription' | 'api') => {
    if (continuingRef.current) return;
    continuingRef.current = true;
    setContinuing(true);
    setContinueError(null);
    try {
      await continueSession(session.sessionId, provider, claudeAuthMode);
      setOpen(false);
    } catch (error) {
      setContinueError((error as Error).message);
    } finally {
      continuingRef.current = false;
      setContinuing(false);
    }
  };
  // Shell history length, fetched each time the menu opens (raw sessions only).
  const [historyLines, setHistoryLines] = useState<number | null>(null);
  // "Clear older than N days": Claude conversations only. Previews are fetched
  // each time the menu opens; undefined = loading, null = unavailable.
  const canTrim = !isRaw && session.sessionType !== 'note' && !session.isArchived
    && (session.provider ?? 'claude') === 'claude'
    && (session.state === 'closed' || !!onResume);
  const [trimPreviews, setTrimPreviews] = useState<Partial<Record<TrimDays, TrimPreview | null>>>({});
  const [trimming, setTrimming] = useState<TrimDays | null>(null);
  const [trimError, setTrimError] = useState<string | null>(null);
  React.useEffect(() => {
    if (!open || !canTrim) { setTrimPreviews({}); setTrimError(null); return; }
    let cancelled = false;
    for (const days of TRIM_DAYS) {
      void fetchTrimPreview(session.sessionId, days).then(p => { if (!cancelled) setTrimPreviews(prev => ({ ...prev, [days]: p })); });
    }
    return () => { cancelled = true; };
  }, [open, canTrim, session.sessionId]);
  const clearOlderThan = async (days: TrimDays) => {
    if (trimming) return;
    setTrimming(days);
    setTrimError(null);
    const r = await trimConversation(session.sessionId, days);
    setTrimming(null);
    if (!r.ok) { setTrimError(r.error); return; }
    setOpen(false);
    if (r.wasLive) onResume?.(r.sessionId, r.cwd || session.cwd);
  };
  // "Group" swaps the menu body for the group picker; null = main items.
  const [groupView, setGroupView] = useState<null | 'list' | 'new' | 'rename'>(null);
  React.useEffect(() => { if (!open) setGroupView(null); }, [open]);
  const fileUnder = (group: string | null) => { setOpen(false); void putGroup(session.sessionId, group); };
  // "Move to room" swaps the menu body the same way. Rooms are fetched when the
  // picker opens — the menu has no snapshot of its own.
  const [roomView, setRoomView] = useState(false);
  const [rooms, setRooms] = useState<RoomOption[] | null>(null);
  const [roomError, setRoomError] = useState<string | null>(null);
  const [movingRoom, setMovingRoom] = useState(false);
  React.useEffect(() => { if (!open) { setRoomView(false); setRooms(null); setRoomError(null); } }, [open]);
  React.useEffect(() => {
    if (!roomView) return;
    let cancelled = false;
    fetch('/api/rooms')
      .then(r => { if (!r.ok) throw new Error('Could not load rooms'); return r.json(); })
      .then((d: { rooms?: RoomOption[] }) => { if (!cancelled) setRooms(d.rooms ?? []); })
      .catch(() => { if (!cancelled) setRoomError('Could not load rooms'); });
    return () => { cancelled = true; };
  }, [roomView]);
  const moveToRoom = (room: string | null, group?: string | null) => {
    if (movingRoom) return;
    setMovingRoom(true);
    setRoomError(null);
    void fetch('/api/sessions/room', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: session.sessionId, room, ...(group !== undefined ? { group } : {}) }),
    }).then(async r => {
      if (r.ok) { setOpen(false); return; }
      const d = await r.json().catch(() => ({})) as { error?: string };
      setRoomError(d.error ?? `Move failed (${r.status})`);
    }).catch(() => setRoomError('Move failed')).finally(() => setMovingRoom(false));
  };

  React.useEffect(() => {
    if (!open || !isRaw) { setHistoryLines(null); return; }
    let cancelled = false;
    void fetchShellHistoryLines(session.sessionId).then(n => { if (!cancelled) setHistoryLines(n); });
    return () => { cancelled = true; };
  }, [open, isRaw, session.sessionId]);

  React.useEffect(() => {
    if (!open) return;
    function handler(e: MouseEvent) {
      const t = e.target as Node;
      if (ref.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    }
    // The menu is portaled with fixed coords — any scroll or resize would strand it.
    function dismiss(e: Event) {
      if (e.type === 'scroll' && menuRef.current?.contains(e.target as Node)) return;
      // Opened from the room list: a reply streaming in the conversation beside it is no reason to close.
      if (e.type === 'scroll' && at && !(e.target as Node).contains(ref.current)) return;
      setOpen(false);
    }
    function onKey(e: KeyboardEvent) { if (at && e.key === 'Escape') setOpen(false); }
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', handler);
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [open]);

  // Portaled to <body> so no panel/feed stacking context or overflow can cover it.
  // Opens downward; flips upward when the space below is too short.
  React.useLayoutEffect(() => {
    if (at) return;
    if (!open || !burgerRef.current) { setMenuPos(null); return; }
    const r = burgerRef.current.getBoundingClientRect();
    const right = window.innerWidth - r.right;
    const MENU_H = 320;
    setMenuPos(window.innerHeight - r.bottom < MENU_H && r.top > window.innerHeight - r.bottom
      ? { bottom: window.innerHeight - r.top + 4, right }
      : { top: r.bottom + 4, right });
  }, [open]);

  // Opened at a point: kept inside the window by its real size, which changes
  // as the menu swaps to a picker or its rooms load.
  React.useLayoutEffect(() => {
    const el = menuRef.current;
    if (!at || !open || !el) return;
    const place = () => {
      const r = el.getBoundingClientRect();
      const left = Math.max(8, Math.min(at.x, window.innerWidth - r.width - 8));
      const top = Math.max(8, Math.min(at.y, window.innerHeight - r.height - 8));
      setMenuPos(prev => (prev?.left === left && prev.top === top ? prev : { left, top }));
    };
    place();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, at?.x, at?.y]);
  const shownPos = at ? (menuPos ?? { left: at.x, top: at.y }) : menuPos;

  React.useEffect(() => () => { if (copiedTimer.current) clearTimeout(copiedTimer.current); }, []);

  const copy = (e: React.MouseEvent, what: 'ref' | 'conv', text: string) => {
    e.stopPropagation();
    void navigator.clipboard.writeText(text);
    setCopied(what);
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => { setCopied(null); setOpen(false); }, 900);
  };
  const act = (fn: () => void) => (e: React.MouseEvent) => { e.stopPropagation(); setOpen(false); fn(); };

  return (
    <div ref={ref} style={at ? { position: 'fixed' } : anchorStyle ?? { position: 'absolute', top: 4, right: 4, zIndex: 10 }}>
      {at ? ReactDOM.createPortal(
        <span ref={pointRef} aria-hidden="true" style={{ position: 'fixed', left: at.x, top: at.y, width: 0, height: 0 }} />,
        document.body,
      ) : <button
        ref={burgerRef}
        onClick={(e) => { e.stopPropagation(); setOpen(o => !o); }}
        style={{
          background: 'rgba(30,30,40,0.85)', border: '1px solid rgba(255,255,255,0.12)',
          borderRadius: 4, color: 'rgba(255,255,255,0.4)', width: buttonSize, height: buttonSize,
          cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
          padding: 0, opacity: 0.5,
        }}
        onMouseEnter={(e) => { e.currentTarget.style.opacity = '1'; }}
        onMouseLeave={(e) => { e.currentTarget.style.opacity = '0.5'; }}
        title="Options"
      >
        {/* "More" dots, not a burger: the app menu in the header is the burger. */}
        <svg width="12" height="4" viewBox="0 0 12 4" fill="currentColor">
          <circle cx="2" cy="2" r="1.3"/>
          <circle cx="6" cy="2" r="1.3"/>
          <circle cx="10" cy="2" r="1.3"/>
        </svg>
      </button>}
      {open && shownPos && ReactDOM.createPortal(
        <div ref={menuRef} role="menu" aria-label={`Options for ${name}`} onMouseDown={(e) => e.stopPropagation()} style={{
          position: 'fixed', ...shownPos, ...(at ? { maxHeight: 'calc(100vh - 16px)', overflowY: 'auto', boxSizing: 'border-box' } : {}), background: '#1e1e2e',
          border: '1px solid rgba(255,255,255,0.1)', borderRadius: 8, padding: 4,
          boxShadow: '0 8px 32px rgba(0,0,0,0.4)', zIndex: 10000, minWidth: 140,
        }}>
          <MenuTitle name={name} />
          {mergeView ? <MergeSessionPicker sourceId={session.sessionId} onBack={() => setMergeView(false)} onDone={() => setOpen(false)} /> : takeOverView ? (
            <TakeOverPicker targetId={session.sessionId} closed={session.state === 'closed'} onBack={() => setTakeOverView(false)} onDone={() => setOpen(false)} />
          ) : continueView ? <>
            <MenuItem icon={ICONS.back} label="Continue with…" disabled={continuing} onClick={() => setContinueView(false)} />
            <MenuDivider />
            <div style={{ padding: '6px 12px', maxWidth: 230, fontSize: 12, color: 'rgba(255,255,255,0.55)' }}>
              Starts a new agent with this conversation and folder. The original session stays available.
            </div>
            <MenuItem icon={ICONS.conversation} label="Claude · Subscription" disabled={continuing}
              onClick={(e) => { e.stopPropagation(); void continueWith('claude', 'subscription'); }} />
            <MenuItem icon={ICONS.conversation} label="Claude · API" disabled={continuing} title="Uses API billing only when explicitly selected"
              onClick={(e) => { e.stopPropagation(); void continueWith('claude', 'api'); }} />
            <MenuItem icon={ICONS.conversation} label="Codex" disabled={continuing}
              onClick={(e) => { e.stopPropagation(); void continueWith('codex'); }} />
            <MenuItem icon={ICONS.conversation} label="Antigravity" disabled={continuing}
              onClick={(e) => { e.stopPropagation(); void continueWith('antigravity'); }} />
            {continuing && <div role="status" style={{ padding: '6px 12px', fontSize: 12 }}>Starting agent…</div>}
            {continueError && <div role="alert" style={{ padding: '6px 12px', maxWidth: 250, fontSize: 12, color: '#ff6b6b' }}>{continueError}</div>}
          </> : roomView ? (
            <RoomPicker
              rooms={rooms}
              error={roomError}
              currentCwd={session.roomCwd ?? session.cwd}
              homeCwd={session.homeRoomCwd ?? session.cwd}
              ownCwd={session.cwd}
              currentGroup={session.group}
              moving={movingRoom}
              onBack={() => setRoomView(false)}
              onMove={moveToRoom}
            />
          ) : groupView ? (
            <GroupPicker
              view={groupView}
              current={session.group}
              names={groupNames(roomSessions ?? []).filter(g => g !== session.group)}
              onView={setGroupView}
              onFile={fileUnder}
              onRename={(to) => {
                if (roomId && session.group) renameGroup(roomId, roomSessions ?? [], session.group, to);
                setOpen(false);
              }}
            />
          ) : <>
          {/* Most used first: Close and Archive lead the menu. */}
          {onClose && <MenuItem icon={ICONS.close} label="Close" onClick={act(onClose)} />}
          {onArchive && <MenuItem icon={ICONS.archive} label="Archive" onClick={act(onArchive)} />}
          {(onClose || onArchive) && <MenuDivider />}
          <MenuItem
            icon={copied === 'ref' ? ICONS.check : ICONS.copy}
            label={copied === 'ref' ? 'Copied' : 'Copy session ID'}
            title={sessionRef}
            done={copied === 'ref'}
            onClick={(e) => copy(e, 'ref', sessionRef)}
          />
          {getConversationText && (
            <MenuItem
              icon={copied === 'conv' ? ICONS.check : ICONS.conversation}
              label={copied === 'conv' ? 'Copied' : 'Copy conversation'}
              done={copied === 'conv'}
              onClick={(e) => copy(e, 'conv', getConversationText())}
            />
          )}
          {onPresent && <MenuItem icon={ICONS.present} label="Presentation mode" title="Conversation fills the window; press Esc to leave" onClick={act(onPresent)} />}
          <MenuItem icon={ICONS.star} label={session.starred ? 'Unstar' : 'Star'}
            title="Starred sessions are also listed in the Starred room at the top of the room list"
            onClick={act(() => { void putStar(session.sessionId, !session.starred); })} />
          <MenuItem icon={ICONS.palette} label="Icon & color…" onClick={act(() => setAppearanceOpen(true))} />
          {(!session.isArchived || (roomId && roomSessions)) && <MenuDivider />}
          {!session.isArchived && (
            <MenuItem icon={ICONS.room} label="Move to room…" hint={(session.roomCwd ?? session.cwd) !== (session.homeRoomCwd ?? session.cwd) ? 'moved' : undefined}
              title="Show this session in another room. It keeps running in its own folder."
              onClick={(e) => { e.stopPropagation(); setRoomView(true); }} />
          )}
          {roomId && roomSessions && (
            <MenuItem icon={ICONS.group} label="Move to group…" hint={session.group}
              title="Move this session to a group in this room"
              onClick={(e) => { e.stopPropagation(); setGroupView('list'); }} />
          )}
          {(!session.isArchived || (roomId && roomSessions)) && <MenuDivider />}
          {onNewSession && <MenuItem icon={ICONS.newSession} label="New session here" title="Quick spawn in this room and switch to it" hover="#d4af37" hoverBg="rgba(212,175,55,0.1)" onClick={act(onNewSession)} />}
          {onClone && <MenuItem icon={ICONS.clone} label="Clone" hover="#d4af37" hoverBg="rgba(212,175,55,0.1)" onClick={act(onClone)} />}
          {!isRaw && session.sessionType !== 'note' && !session.isArchived && (
            <MenuItem icon={ICONS.conversation} label="Continue with…" title="Continue this conversation with a new Claude, Codex or Antigravity agent"
              onClick={(e) => { e.stopPropagation(); setContinueView(true); }} />
          )}
          {!isRaw && session.sessionType !== 'note' && !session.isArchived && (
            <MenuItem icon={ICONS.conversation} label="Take over from…" title="Continue another session's work in this one"
              onClick={(e) => { e.stopPropagation(); setTakeOverView(true); }} />
          )}
          {!isRaw && session.sessionType !== 'note' && !session.isArchived && (
            <MenuItem icon={ICONS.conversation} label="Merge conversation…" title="Add this conversation's context to an existing session"
              onClick={(e) => { e.stopPropagation(); setMergeView(true); }} />
          )}
          {onClear && <MenuItem icon={ICONS.clear} label="Clear" hover="#fb923c" hoverBg="rgba(251,146,60,0.1)" onClick={act(onClear)} />}
          {canTrim && TRIM_DAYS.map(days => {
            const busy = session.state === 'working' || session.state === 'thinking';
            const t = trimItemText(trimPreviews[days], days, busy);
            const off = !t.enabled || trimming !== null;
            return (
              <MenuItem
                key={days}
                icon={ICONS.trim}
                label={trimming === days ? `Clearing older than ${days} days…` : `Clear older than ${days} days`}
                hint={trimming === days ? undefined : t.hint}
                title={t.title}
                disabled={trimming !== null}
                {...(off
                  ? { color: 'rgba(255,255,255,0.45)', hover: 'rgba(255,255,255,0.45)', hoverBg: 'transparent' }
                  : { hover: '#fb923c', hoverBg: 'rgba(251,146,60,0.1)' })}
                onClick={(e) => { e.stopPropagation(); if (!off) void clearOlderThan(days); }}
              />
            );
          })}
          {trimError && <div role="alert" style={{ padding: '6px 12px', maxWidth: 260, fontSize: 13, color: '#ff8a8a', whiteSpace: 'normal' }}>{trimError}</div>}
          {isRaw && (historyLines !== null && historyLines > SHELL_HISTORY_KEEP_LINES ? (
            <MenuItem
              icon={ICONS.trim}
              label={`Trim history to last ${SHELL_HISTORY_KEEP_LINES} lines`}
              hint={`${historyLines.toLocaleString()} lines`}
              title="Older output is deleted for good; the shell keeps running"
              hover="#fb923c" hoverBg="rgba(251,146,60,0.1)"
              onClick={act(() => { void trimShellHistory(session.sessionId, session.overlordId ?? session.sessionId); })}
            />
          ) : (
            // Always listed for shells, so the option can be found; nothing to cut yet.
            <MenuItem
              icon={ICONS.trim}
              label={`Trim history to last ${SHELL_HISTORY_KEEP_LINES} lines`}
              hint={historyLines === null ? '…' : `${historyLines.toLocaleString()} lines`}
              title={`Available once the history is over ${SHELL_HISTORY_KEEP_LINES} lines`}
              color="rgba(255,255,255,0.35)" hover="rgba(255,255,255,0.35)" hoverBg="transparent"
              onClick={act(() => {})}
            />
          ))}
          {/* Notes have nothing between the move items and Delete: one divider, not two. */}
          {onDelete && (session.sessionType !== 'note' || !!onNewSession || !!onClone || !!onClear) && <MenuDivider />}
          {onDelete && <MenuItem icon={ICONS.trash} label={deleteArmed ? 'Delete for good?' : 'Delete'}
            title={deleteArmed ? 'Click again to delete this session' : undefined}
            color="#ff6b6b" hover="#ff6b6b" hoverBg="rgba(255,107,107,0.1)"
            onClick={confirmDelete && !deleteArmed ? (e) => { e.stopPropagation(); setDeleteArmed(true); } : act(onDelete)} />}
          </>}
        </div>,
        document.body,
      )}
      <ColorPicker
        sessionId={session.sessionId}
        color={session.color}
        icon={session.icon}
        isRaw={isRaw}
        anchorRef={at ? pointRef : burgerRef}
        open={appearanceOpen}
        onOpenChange={setAppearanceOpen}
        onChange={(c) => putSessionColor(session.sessionId, c)}
        onIconChange={(i) => putSessionIcon(session.sessionId, i)}
      />
    </div>
  );
}

const svg = (d: React.ReactNode) => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{d}</svg>
);

export const ICONS = {
  present: svg(<><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" /></>),
  star: svg(<path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 16.9l-5.2 2.8 1-5.9-4.3-4.1 5.9-.8z" />),
  close: svg(<><circle cx="12" cy="12" r="9" /><path d="M15 9l-6 6M9 9l6 6" /></>),
  archive: svg(<><rect x="3" y="4" width="18" height="5" rx="1" /><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4" /></>),
  copy: svg(<><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" /></>),
  conversation: svg(<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />),
  palette: svg(<><path d="M12 3a9 9 0 1 0 0 18c1 0 1.5-.8 1.5-1.5 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1 0-.8.7-1.5 1.5-1.5H16a5 5 0 0 0 5-5c0-4.4-4-7.8-9-7.8z" /><circle cx="7.5" cy="10.5" r="1" /><circle cx="12" cy="7.5" r="1" /><circle cx="16.5" cy="10.5" r="1" /></>),
  clone: svg(<><rect x="8" y="8" width="13" height="13" rx="2" /><path d="M4 16V5a1 1 0 0 1 1-1h11M14.5 11.5v6M11.5 14.5h6" /></>),
  clear: svg(<path d="M3 6h18M7 12h10M10 18h4" />),
  newSession: svg(<><path d="M7 3v8M3 7h8" /><path d="M16 4l-4 8h5l-3 8" /></>),
  trash: svg(<><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1L5 6" /></>),
  check: svg(<path d="M5 12l5 5L20 7" />),
  trim: svg(<><path d="M4 6h16M4 10h16" /><path d="M4 15h10M4 19h6" strokeDasharray="2 3" /></>),
  group: svg(<><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></>),
  back: svg(<path d="M15 18l-6-6 6-6" />),
  plus: svg(<path d="M12 5v14M5 12h14" />),
  pencil: svg(<path d="M4 20h4L19 9l-4-4L4 16zM14 6l4 4" />),
  ungroup: svg(<path d="M6 6l12 12M18 6L6 18" />),
  room: svg(<><path d="M4 21V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v16M2 21h20M15 9h4a1 1 0 0 1 1 1v11" /><path d="M11 13v.01" /></>),
  home: svg(<path d="M3 11l9-7 9 7M5 10v10h14V10" />),
};

interface RoomOption { id: string; name: string; cwd: string; sessionCount: number; groups?: string[] }

/** The "Move to room" view of the session menu. The move is logical: the
 *  session is shown in the picked room and keeps running in its own folder. */
function RoomPicker({ rooms, error, currentCwd, homeCwd, ownCwd, currentGroup, moving, onBack, onMove }: {
  rooms: RoomOption[] | null; error: string | null;
  currentCwd: string; homeCwd: string;
  /** Folder it runs in; differs from `homeCwd` for a worktree shown under its repo. */
  ownCwd: string;
  currentGroup?: string; moving: boolean;
  onBack: () => void;
  onMove: (room: string | null, group?: string | null) => void;
}) {
  const [target, setTarget] = useState<RoomOption | null>(null);
  const stop = (fn: () => void) => (e: React.MouseEvent) => { e.stopPropagation(); fn(); };
  const selectRoom = (room: RoomOption) => {
    if (room.groups?.length) setTarget(room);
    else onMove(room.cwd === homeCwd ? null : room.cwd);
  };
  const moved = currentCwd !== homeCwd;
  const others = (rooms ?? []).filter(r => r.cwd !== currentCwd && r.cwd !== homeCwd && r.cwd !== ownCwd);
  const ownName = ownCwd.split(/[\\/]/).filter(Boolean).pop() ?? ownCwd;
  const ownRoom = (rooms ?? []).find(r => r.cwd === ownCwd) ?? { id: ownCwd, name: ownName, cwd: ownCwd, sessionCount: 0 };
  const homeName = homeCwd.split(/[\\/]/).filter(Boolean).pop() ?? homeCwd;
  const homeRoom = (rooms ?? []).find(r => r.cwd === homeCwd) ?? { id: homeCwd, name: homeName, cwd: homeCwd, sessionCount: 0 };
  const note: React.CSSProperties = { padding: '6px 12px', fontSize: 12, color: 'rgba(255,255,255,0.45)', fontFamily: 'Inter, sans-serif' };
  if (target) {
    const destination = target.cwd === homeCwd ? null : target.cwd;
    return <>
      <MenuItem icon={ICONS.back} label={target.name} disabled={moving} onClick={stop(() => setTarget(null))} />
      <MenuDivider />
      <MenuItem icon={ICONS.room} label={currentGroup ? 'Keep current group' : 'Move without group'} hint={currentGroup} disabled={moving} onClick={stop(() => onMove(destination))} />
      {currentGroup && <MenuItem icon={ICONS.ungroup} label="Move without group" disabled={moving} onClick={stop(() => onMove(destination, null))} />}
      <MenuDivider />
      <div style={note}>Or choose an existing group</div>
      <div style={{ maxHeight: 280, overflowY: 'auto' }}>
        {target.groups?.map(group => <MenuItem key={group} icon={ICONS.group} label={group} disabled={moving} onClick={stop(() => onMove(destination, group))} />)}
      </div>
      {moving && <div role="status" style={note}>Moving…</div>}
      {error && <div role="alert" style={{ ...note, color: '#ff6b6b' }}>{error}</div>}
    </>;
  }
  return (
    <>
      <MenuItem icon={ICONS.back} label="Move to room" color="rgba(255,255,255,0.45)" onClick={stop(onBack)} />
      <MenuDivider />
      {moved && <MenuItem icon={ICONS.home} label={`Back to ${homeName}`} title={homeCwd} disabled={moving} onClick={stop(() => selectRoom(homeRoom))} />}
      {ownCwd !== homeCwd && ownCwd !== currentCwd && <MenuItem icon={ICONS.room} label={`Own room: ${ownName}`} title={`Show it in a room for its worktree folder\n${ownCwd}`} disabled={moving} onClick={stop(() => selectRoom(ownRoom))} />}
      <div style={{ maxHeight: 320, overflowY: 'auto' }}>
        {others.map(r => (
          <MenuItem key={r.cwd} icon={ICONS.room} label={r.name} hint={String(r.sessionCount)} title={r.cwd} disabled={moving} onClick={stop(() => selectRoom(r))} />
        ))}
      </div>
      {rooms === null && !error && <div style={note}>Loading…</div>}
      {rooms !== null && others.length === 0 && !moved && <div style={note}>No other rooms</div>}
      {error && <div style={{ ...note, color: '#ff6b6b' }}>{error}</div>}
    </>
  );
}

/** The "Group" view of the session menu: file under an existing / new group, rename the current one, or ungroup. */
function GroupPicker({ view, current, names, onView, onFile, onRename }: {
  view: 'list' | 'new' | 'rename'; current?: string; names: string[];
  onView: (v: 'list' | 'new' | 'rename' | null) => void;
  onFile: (group: string | null) => void;
  onRename: (to: string) => void;
}) {
  const stop = (fn: () => void) => (e: React.MouseEvent) => { e.stopPropagation(); fn(); };
  return (
    <>
      <MenuItem icon={ICONS.back} label="Move to group" hint={current} color="rgba(255,255,255,0.45)" onClick={stop(() => onView(null))} />
      <MenuDivider />
      {names.map(g => <MenuItem key={g} icon={ICONS.group} label={g} onClick={stop(() => onFile(g))} />)}
      {view === 'new'
        ? <MenuInput label="New group name" placeholder="Group name" onSubmit={v => onFile(v)} onCancel={() => onView('list')} />
        : <MenuItem icon={ICONS.plus} label="New group…" onClick={stop(() => onView('new'))} />}
      {current && (view === 'rename'
        ? <MenuInput label={`Rename group ${current}`} initial={current} onSubmit={onRename} onCancel={() => onView('list')} />
        : <MenuItem icon={ICONS.pencil} label={`Rename “${current}”…`} title="Renames the group for every session in it" onClick={stop(() => onView('rename'))} />)}
      {current && <MenuItem icon={ICONS.ungroup} label="Remove from group" color="rgba(255,255,255,0.45)" onClick={stop(() => onFile(null))} />}
    </>
  );
}

function MenuInput({ label, placeholder, initial, onSubmit, onCancel }: {
  label: string; placeholder?: string; initial?: string;
  onSubmit: (value: string) => void; onCancel: () => void;
}) {
  return (
    <input
      autoFocus maxLength={40} aria-label={label} placeholder={placeholder} defaultValue={initial}
      onFocus={e => e.currentTarget.select()}
      onClick={e => e.stopPropagation()}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === 'Escape') onCancel();
        else if (e.key === 'Enter' && e.currentTarget.value.trim()) onSubmit(e.currentTarget.value.trim());
      }}
      style={{
        display: 'block', width: 'calc(100% - 8px)', margin: '3px 4px', padding: '5px 8px', boxSizing: 'border-box',
        background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.15)', borderRadius: 5,
        color: '#fff', fontSize: 13, outline: 'none',
      }}
    />
  );
}

const MENU_TEXT = 'rgba(255,255,255,0.7)';

export function MenuItem({ icon, label, hint, title, onClick, done, disabled, color = MENU_TEXT, hover = '#cbd5e1', hoverBg = 'rgba(148,163,184,0.15)' }: {
  icon: React.ReactNode; label: string; hint?: string; title?: string; onClick: (e: React.MouseEvent) => void;
  /** Transient success state (after a copy) — green, no hover recolor. */
  done?: boolean; disabled?: boolean; color?: string; hover?: string; hoverBg?: string;
}) {
  const base = done ? '#22c55e' : color;
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      disabled={disabled}
      title={title}
      style={{
        display: 'flex', alignItems: 'center', gap: 10, width: '100%', padding: '7px 12px',
        background: 'none', border: 'none', borderRadius: 5, color: base,
        fontSize: 13, textAlign: 'left', cursor: disabled ? 'wait' : 'pointer', opacity: disabled ? 0.5 : 1, whiteSpace: 'nowrap',
      }}
      onMouseEnter={(e) => { e.currentTarget.style.background = hoverBg; if (!done) e.currentTarget.style.color = hover; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = base; }}
    >
      <span style={{ display: 'flex', opacity: 0.85, flexShrink: 0 }}>{icon}</span>
      {label}
      {hint && <span style={{ marginLeft: 'auto', paddingLeft: 16, fontSize: 11, color: 'rgba(255,255,255,0.6)', fontVariantNumeric: 'tabular-nums' }}>{hint}</span>}
    </button>
  );
}

/** Which session the menu acts on. Zero width + min-width: a long name wraps
 *  inside the menu instead of widening it. Sticky, so it stays when the menu scrolls. */
const MenuTitle = ({ name }: { name: string }) => (
  <div data-menu-title title={name} style={{
    position: 'sticky', top: -4, zIndex: 1, background: '#1e1e2e', width: 0, minWidth: '100%', boxSizing: 'border-box',
    padding: '7px 12px 8px', marginBottom: 4, borderBottom: '1px solid rgba(255,255,255,0.08)',
  }}>
    <div style={{
      fontFamily: 'Inter, sans-serif', fontSize: 13, fontWeight: 600, lineHeight: 1.35, color: '#e8e8e8', overflowWrap: 'anywhere',
      display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden',
    }}>{name}</div>
  </div>
);

export const MenuDivider = () => <div style={{ height: 1, margin: '4px 6px', background: 'rgba(255,255,255,0.08)' }} />;
