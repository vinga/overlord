import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useOfficeData } from '../hooks/useOfficeData';
import { sortRoomsByOrder } from '../hooks/useRoomsListOrder';
import { useMarkSeenOnOpen } from '../hooks/useMarkSeenOnOpen';
import type { Room } from '../types';
import { groupSessions, type MobileSessionRow } from './groupSessions';
import { SessionList } from './SessionList';
import { Conversation } from './Conversation';
import styles from './mobile.module.css';

const NO_ROOMS: Room[] = [];
const NO_ORDER: string[] = [];
const NO_SESSION_ORDER: Record<string, string[]> = {};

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


  const { snapshot, connected, connecting, sendMessage } = useOfficeData(undefined, { focusOvrId: selectedId, lite: true });

  const rooms = snapshot?.rooms ?? NO_ROOMS;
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
  useMarkSeenOnOpen(rooms, selectedId);

  useEffect(() => {
    const onHashChange = () => setSelectedId(sessionIdFromHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Opening a session pushes a history entry, so Android's back button returns
  // to the list instead of leaving the app.
  const openSession = useCallback((row: MobileSessionRow) => {
    window.location.hash = `#session/${encodeURIComponent(row.id)}`;
  }, []);
  const closeSession = useCallback(() => {
    if (window.history.length > 1 && sessionIdFromHash()) window.history.back();
    else window.location.hash = '';
  }, []);

  const list = useMemo(
    () => groupSessions({ rooms, sortRooms, getSessionOrder: getOrder, query }),
    [rooms, sortRooms, getOrder, query],
  );
  // The open session is looked up without the search filter applied.
  const selected = useMemo(() => {
    if (!selectedId) return null;
    const all = query ? groupSessions({ rooms, sortRooms, getSessionOrder: getOrder }) : list;
    for (const room of all.rooms) {
      const row = room.rows.find(r => r.id === selectedId || r.session.sessionId === selectedId);
      if (row) return row;
    }
    return null;
  }, [selectedId, rooms, sortRooms, getOrder, query, list]);

  return (
    <div className={styles.app}>
      {!connected && (
        <div className={styles.banner} role="status">
          {connecting ? 'Connecting to the laptop…' : 'No connection to the laptop. Retrying…'}
        </div>
      )}
      {selectedId ? (
        <Conversation
          row={selected}
          loading={!snapshot}
          connected={connected}
          sendMessage={sendMessage}
          onBack={closeSession}
        />
      ) : (
        <SessionList
          list={list}
          loading={!snapshot}
          query={query}
          onQueryChange={setQuery}
          onOpen={openSession}
        />
      )}
    </div>
  );
}
