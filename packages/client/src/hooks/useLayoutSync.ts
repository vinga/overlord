import { useEffect } from 'react';
import { roomsListOrderStore } from './useRoomsListOrder';
import { roomSessionOrderStore } from './useRoomOrder';

interface LayoutSettings {
  roomsListOrder?: string[];
  roomSessionOrder?: Record<string, string[]>;
}

/**
 * Feeds the server's copy of the room and session order into the local stores.
 * Mount once per app shell, with the settings from the live snapshot. Does
 * nothing until the first snapshot arrives — "no snapshot yet" must not read as
 * "the server has no order".
 */
export function useLayoutSync(settings: LayoutSettings | undefined): void {
  const roomsListOrder = settings?.roomsListOrder;
  const roomSessionOrder = settings?.roomSessionOrder;
  const ready = settings !== undefined;
  useEffect(() => {
    if (!ready) return;
    roomsListOrderStore.applyServer(roomsListOrder);
    roomSessionOrderStore.applyServer(roomSessionOrder);
  }, [ready, roomsListOrder, roomSessionOrder]);
}
