import { useSyncExternalStore, useCallback } from 'react';
import { createSyncedStore } from '../lib/syncedLayoutStore';

const STORAGE_KEY = 'overlord:roomsListOrder';

// Ordered list of room IDs, shared across devices through the server's settings.
export const roomsListOrderStore = createSyncedStore<string[]>({
  storageKey: STORAGE_KEY,
  settingsKey: 'roomsListOrder',
  empty: [],
  isEmpty: order => order.length === 0,
});

/** Rooms in a stored order. Unknown rooms go to the end; the internal
 *  query-worker room is always last. Pure — safe inside useMemo. */
export function sortRoomsByOrder<T extends { id: string; name?: string }>(rooms: T[], order: string[]): T[] {
  return [...rooms].sort((a, b) => {
    const aIsQW = a.name === 'query-worker';
    const bIsQW = b.name === 'query-worker';
    if (aIsQW !== bIsQW) return aIsQW ? 1 : -1;
    const ai = order.indexOf(a.id);
    const bi = order.indexOf(b.id);
    if (ai === -1 && bi === -1) return 0;
    if (ai === -1) return 1;
    if (bi === -1) return -1;
    return ai - bi;
  });
}

export function useRoomsListOrder() {
  const order = useSyncExternalStore(roomsListOrderStore.subscribe, roomsListOrderStore.get);

  /**
   * Sort rooms by persisted order. Unknown rooms go to the end.
   * Call this inside useMemo — it is side-effect-free.
   */
  const sortRooms = useCallback(
    <T extends { id: string; name?: string }>(rooms: T[]): T[] => sortRoomsByOrder(rooms, order),
    [order],
  );

  /**
   * Register room IDs that have never been seen before.
   * Call this from a useEffect so it doesn't run during render.
   */
  const registerRooms = useCallback((roomIds: string[]) => {
    const currentOrder = roomsListOrderStore.get();
    const knownIds = new Set(currentOrder);
    const newIds = roomIds.filter(id => !knownIds.has(id));
    if (newIds.length > 0) {
      roomsListOrderStore.set([...currentOrder, ...newIds]);
    }
  }, []);

  /**
   * Move draggedId to immediately before targetId.
   */
  const moveRoom = useCallback((draggedId: string, targetId: string) => {
    if (draggedId === targetId) return;
    const prev = roomsListOrderStore.get();
    const next = prev.filter(id => id !== draggedId);
    const targetIdx = next.indexOf(targetId);
    if (targetIdx === -1) return;
    next.splice(targetIdx, 0, draggedId);
    roomsListOrderStore.set(next);
  }, []);

  return { sortRooms, registerRooms, moveRoom };
}