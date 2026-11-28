import { useSyncExternalStore, useCallback } from 'react';
import { createSyncedStore } from '../lib/syncedLayoutStore';

const STORAGE_KEY = 'overlord:roomOrder';

type RoomOrderMap = Record<string, string[]>;

// Shared store — all useRoomOrder() instances see the same state, and every
// device sees the same order through the server's settings.
export const roomSessionOrderStore = createSyncedStore<RoomOrderMap>({
  storageKey: STORAGE_KEY,
  settingsKey: 'roomSessionOrder',
  empty: {},
  isEmpty: map => Object.keys(map).length === 0,
});

function updateMap(fn: (prev: RoomOrderMap) => RoomOrderMap): void {
  const prev = roomSessionOrderStore.get();
  const next = fn(prev);
  if (next !== prev) roomSessionOrderStore.set(next);
}

export function useRoomOrder() {
  const orderMap = useSyncExternalStore(roomSessionOrderStore.subscribe, roomSessionOrderStore.get);

  const getOrder = useCallback(
    (roomSlug: string): string[] => orderMap[roomSlug] ?? [],
    [orderMap],
  );

  const setOrder = useCallback((roomSlug: string, sessionIds: string[]) => {
    updateMap(prev => ({ ...prev, [roomSlug]: sessionIds }));
  }, []);

  // Replace oldId with newId across all room order arrays (called on /clear)
  const migrateSession = useCallback((oldId: string, newId: string) => {
    updateMap(prev => {
      let changed = false;
      const next: RoomOrderMap = {};
      for (const [slug, ids] of Object.entries(prev)) {
        const idx = ids.indexOf(oldId);
        if (idx !== -1) {
          const newIds = [...ids];
          newIds[idx] = newId;
          next[slug] = newIds;
          changed = true;
        } else {
          next[slug] = ids;
        }
      }
      if (!changed) return prev;
      return next;
    });
  }, []);

  return { getOrder, setOrder, migrateSession };
}
