import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useOfficeData } from '../hooks/useOfficeData';
import { sortRoomsByOrder } from '../hooks/useRoomsListOrder';
import { useMarkSeenOnOpen } from '../hooks/useMarkSeenOnOpen';
import type { Room } from '../types';
import { findRow, groupSessions, type MobileHiddenRoom, type MobileRoomGroup, type MobileSessionRow } from './groupSessions';
import { newSession, setRoomHidden } from './roomActions';
import { SessionList } from './SessionList';
import { Conversation } from './Conversation';
import { AppMenu } from './AppMenu';
import { SessionNavigation } from './SessionNavigation';
import { useSessionSwipe, swipeDestination } from './useSessionSwipe';
import { useMobileNetwork, mobileUpdateInterval, readNetworkMode, type NetworkMode } from './useMobileNetwork';
import { UpdateSettings, readUpdateSeconds, readAutoUpdates } from './UpdateSettings';
import styles from './mobile.module.css';
import { StopWhileWorkingDialog } from '../components/StopWhileWorkingDialog';

const NO_ROOMS: Room[] = [];
const NO_ORDER: string[] = [];
const NO_SESSION_ORDER: Record<string, string[]> = {};
/** How long a just-opened session may be missing from the snapshot before the
 *  screen says it is gone (a closed one arrives with the next snapshot). */
const OPEN_GRACE_MS = 5000;
/** Give up opening a new session after this long. */
const NEW_SESSION_WAIT_MS = 25_000;

function sessionIdFromHash(): string | null {
  const m = window.location.hash.match(/^#session\/([^/]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

/**
 * The phone interface: a session list and one conversation at a time. It shares
 * the data layer with the desktop office (same WebSocket, same snapshot) and
 * nothing of its layout — no terminal, no office grid, no side panels.
 */
export default function MobileApp() {
  const [selectedId, setSelectedId] = useState<string | null>(sessionIdFromHash);
  const [query, setQuery] = useState('');
  const [updateSeconds, setUpdateSeconds] = useState(readUpdateSeconds);
  const [autoUpdates, setAutoUpdates] = useState(readAutoUpdates);
  const [networkMode, setNetworkMode] = useState(readNetworkMode);
  const network = useMobileNetwork();
  const minIntervalMs = mobileUpdateInterval(updateSeconds, autoUpdates, networkMode, network);
  const saveUpdates = useCallback((seconds: number, auto: boolean, mode: NetworkMode) => {
    setUpdateSeconds(seconds); setAutoUpdates(auto); setNetworkMode(mode);
  }, []);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [appMenuOpen, setAppMenuOpen] = useState(false);
  const openAppMenu = useCallback(() => setAppMenuOpen(true), []);
  const closeAppMenu = useCallback(() => setAppMenuOpen(false), []);
  const openUpdates = useCallback(() => setUpdatesOpen(true), []);
  const closeUpdates = useCallback(() => setUpdatesOpen(false), []);


  const { snapshot, connected, connecting, sendMessage, confirmRead, confirmStar } = useOfficeData(undefined, { focusOvrId: selectedId, lite: true, minIntervalMs, autoUpdates });

  // Hide / show is applied at once here and kept until the server's snapshot
  // agrees, so the list does not jump back while a lite update is pending.
  const [hiddenOverride, setHiddenOverride] = useState<Record<string, boolean>>({});
  const snapshotRooms = snapshot?.rooms ?? NO_ROOMS;
  const rooms = useMemo(() => {
    const ids = Object.keys(hiddenOverride);
    if (ids.length === 0) return snapshotRooms;
    return snapshotRooms.map(r => (r.id in hiddenOverride && (r.hidden === true) !== hiddenOverride[r.id] ? { ...r, hidden: hiddenOverride[r.id] } : r));
  }, [snapshotRooms, hiddenOverride]);
  useEffect(() => {
    const ids = Object.keys(hiddenOverride);
    if (ids.length === 0) return;
    const settled = ids.filter(id => snapshotRooms.find(r => r.id === id && (r.hidden === true) === hiddenOverride[id]));
    if (settled.length === 0) return;
    setHiddenOverride(prev => {
      const next = { ...prev };
      for (const id of settled) delete next[id];
      return next;
    });
  }, [snapshotRooms, hiddenOverride]);
  const hideRoom = useCallback((room: { id: string; cwd: string }) => {
    setHiddenOverride(prev => ({ ...prev, [room.id]: true }));
    void setRoomHidden(room.cwd, true).then(ok => { if (!ok) setHiddenOverride(prev => { const n = { ...prev }; delete n[room.id]; return n; }); });
  }, []);
  const showRoom = useCallback((room: MobileHiddenRoom) => {
    setHiddenOverride(prev => ({ ...prev, [room.id]: false }));
    void setRoomHidden(room.cwd, false).then(ok => { if (!ok) setHiddenOverride(prev => { const n = { ...prev }; delete n[room.id]; return n; }); });
  }, []);
  // Order comes straight from the snapshot. The lite snapshot carries only the
  // part of the shared order that concerns the rooms it sends, so it must never
  // land in the synced stores, which would write it back as the whole order.
  const roomsOrder = snapshot?.settings?.roomsListOrder ?? NO_ORDER;
  const sessionOrder = snapshot?.settings?.roomSessionOrder ?? NO_SESSION_ORDER;
  const sortRooms = useCallback(
    <T extends { id: string; name?: string }>(list: T[]): T[] => sortRoomsByOrder(list, roomsOrder),
    [roomsOrder],
  );
  const getOrder = useCallback((roomId: string): string[] => sessionOrder[roomId] ?? NO_ORDER, [sessionOrder]);
  useMarkSeenOnOpen(rooms, selectedId, { autoReadVisible: true, onMarkedRead: confirmRead });

  useEffect(() => {
    const onHashChange = () => setSelectedId(sessionIdFromHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Opening a session pushes a history entry, so Android's back button returns
  // to the list instead of leaving the app.
  const openId = useCallback((id: string) => {
    window.location.hash = `#session/${encodeURIComponent(id)}`;
  }, []);
  const openSession = useCallback((row: MobileSessionRow) => openId(row.id), [openId]);

  // New session: spawned like the desktop's quick spawn, then opened as soon as
  // it shows up in the snapshot (matched by room folder and name).
  const [pendingNew, setPendingNew] = useState<{ cwd: string; name: string; at: number } | null>(null);
  const startSession = useCallback((room: Pick<MobileRoomGroup, 'cwd' | 'sessions'>) => {
    const name = newSession(sendMessage, room);
    if (name) setPendingNew({ cwd: room.cwd, name, at: Date.now() });
  }, [sendMessage]);
  useEffect(() => {
    if (!pendingNew) return;
    const room = snapshotRooms.find(r => r.cwd === pendingNew.cwd);
    const hit = room?.sessions.find(s => s.proposedName === pendingNew.name && s.startedAt >= pendingNew.at - 5000);
    if (hit) {
      setPendingNew(null);
      openId(hit.overlordId ?? hit.sessionId);
      return;
    }
    const left = pendingNew.at + NEW_SESSION_WAIT_MS - Date.now();
    if (left <= 0) { setPendingNew(null); return; }
    const t = setTimeout(() => setPendingNew(p => (p === pendingNew ? null : p)), left);
    return () => clearTimeout(t);
  }, [pendingNew, snapshotRooms, openId]);

  // A just-opened session that the snapshot has not delivered yet reads as
  // loading, not as gone.
  const [openedAt, setOpenedAt] = useState(0);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!selectedId) return;
    setOpenedAt(Date.now());
    const t = setTimeout(() => setTick(n => n + 1), OPEN_GRACE_MS + 50);
    return () => clearTimeout(t);
  }, [selectedId]);
  const closeSession = useCallback(() => {
    if (window.history.length > 1 && sessionIdFromHash()) window.history.back();
    else window.location.hash = '';
  }, []);

  const list = useMemo(
    () => groupSessions({ rooms, sortRooms, getSessionOrder: getOrder, query }),
    [rooms, sortRooms, getOrder, query],
  );
  const starredSessions = useMemo(
    () => query.trim() ? groupSessions({ rooms, sortRooms, getSessionOrder: getOrder, query: '' }).starred : list.starred,
    [rooms, sortRooms, getOrder, query, list],
  );
  const openCarouselSession = useCallback((id: string) => {
    if (id === selectedId) return;
    if (selectedId === null) openId(id);
    else {
      window.history.replaceState(window.history.state, '', `#session/${encodeURIComponent(id)}`);
      setSelectedId(id);
    }
  }, [selectedId, openId]);
  const navigateView = useCallback((direction: -1 | 1) => {
    const next = swipeDestination(starredSessions.map(s => s.id), selectedId, direction);
    if (next === undefined) return;
    if (next === null) {
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
      setSelectedId(null);
    } else openCarouselSession(next);
  }, [starredSessions, selectedId, openCarouselSession]);
  const swipe = useSessionSwipe(navigateView);
  // The open session may be closed (opened from "Inactive"), so it is looked
  // up in the rooms as sent, not in the list of live rows.
  const selected = useMemo(() => (selectedId ? findRow(rooms, selectedId) : null), [selectedId, rooms]);
  const selectedRoom = useMemo(
    () => (selected ? rooms.find(r => r.sessions.some(s => s.sessionId === selected.session.sessionId)) : undefined),
    [selected, rooms],
  );
  const appMenuRooms = useMemo(() => sortRooms(rooms), [sortRooms, rooms]);

  return (
    <div className={styles.app} {...swipe}>
      <StopWhileWorkingDialog />
      {!connected && (
        <div className={styles.banner} role="status">
          {connecting ? 'Connecting to the laptop…' : 'No connection to the laptop. Retrying…'}
        </div>
      )}
      {selectedId ? (
        <Conversation
          row={selected}
          loading={!snapshot || Date.now() - openedAt < OPEN_GRACE_MS}
          connected={connected}
          sendMessage={sendMessage}
          onBack={closeSession}
          starredSessions={starredSessions}
          onNavigateView={navigateView}
          onSelectSession={openCarouselSession}
          onStarChanged={confirmStar}
          onAppMenu={openAppMenu}
          appMenuOpen={appMenuOpen}
        />
      ) : (
        <SessionList
          list={list}
          onAppMenu={openAppMenu}
          appMenuOpen={appMenuOpen}
          loading={!snapshot}
          query={query}
          onQueryChange={setQuery}
          onOpen={openSession}
          onOpenId={openId}
          onNewSession={startSession}
          onHideRoom={hideRoom}
          onShowRoom={showRoom}
          notice={pendingNew ? `Starting ${pendingNew.name}…` : null}
        />
      )}
      {!selectedId && <SessionNavigation row={null} starred={starredSessions} onNavigate={navigateView} onSelect={openCarouselSession}
        onBack={closeSession} menuOpen={false} />}
      {appMenuOpen && <AppMenu onClose={closeAppMenu} onUpdates={openUpdates} autoUpdates={autoUpdates} updateSeconds={updateSeconds} rooms={appMenuRooms} activeRoom={selectedRoom} onNewSession={startSession} />}
      {updatesOpen && <UpdateSettings seconds={updateSeconds} autoUpdates={autoUpdates} networkMode={networkMode} network={network} onSave={saveUpdates} onClose={closeUpdates} />}
    </div>
  );
}
