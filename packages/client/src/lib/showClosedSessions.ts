import { useSyncExternalStore } from 'react';

/** Show each room's "Inactive" group of closed sessions in the side list.
 *  Shared by the list and the room-visibility menu; remembered per browser. */
const KEY = 'overlord:roomTabsShowClosed';
const listeners = new Set<() => void>();

function read(): boolean {
  try { return localStorage.getItem(KEY) !== 'false'; } catch { return true; }
}
let value = read();

export function setShowClosedSessions(next: boolean): void {
  value = next;
  try { localStorage.setItem(KEY, String(next)); } catch { /* private mode */ }
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useShowClosedSessions(): boolean {
  return useSyncExternalStore(subscribe, () => value, () => value);
}
