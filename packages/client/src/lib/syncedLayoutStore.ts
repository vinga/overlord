/**
 * A layout preference (room order, session order) that is the same on every
 * device. localStorage alone is per origin — the laptop on `localhost:5173` and
 * a phone on the tailnet hostname would each keep their own copy.
 *
 * The server's settings are the shared copy, pushed to every client in the
 * snapshot. localStorage stays as the boot cache, so the first paint is already
 * ordered and an old server without the field still works.
 *
 * Rules:
 *  - Server has a value → adopt it, never push in response.
 *  - Server has none yet → only a loopback origin (the machine the server runs
 *    on) seeds it. A remote device must not win that race with whatever order
 *    it happened to build from the snapshot.
 *  - A local change pushes after a short debounce. Until that push has landed,
 *    incoming server values are ignored: a snapshot built before the PATCH
 *    would otherwise undo the change and then be pushed back as the new truth.
 */

export interface SyncedStoreOptions<T> {
  storageKey: string;
  /** Field name in the server's settings and in `PATCH /api/settings`. */
  settingsKey: string;
  empty: T;
  isEmpty: (value: T) => boolean;
  /** Sends the value to the server. Injected in tests. */
  push?: (settingsKey: string, value: T) => Promise<void>;
  /** True on the machine the server runs on. Injected in tests. */
  isLocalOrigin?: () => boolean;
  debounceMs?: number;
  /** How long after a push incoming values stay ignored (WS vs HTTP ordering). */
  settleMs?: number;
}

export interface SyncedStore<T> {
  get: () => T;
  /** Local change: persists, notifies, and pushes once the store is synced. */
  set: (next: T) => void;
  subscribe: (cb: () => void) => () => void;
  /** Feed the server's current value (`undefined` = the server has none). */
  applyServer: (value: T | undefined) => void;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** True on the machine the server runs on — the one device whose local state
 *  may seed the shared copy. */
export function isLocalOrigin(): boolean {
  return typeof location !== 'undefined' && LOOPBACK.has(location.hostname);
}

async function defaultPush(settingsKey: string, value: unknown): Promise<void> {
  await fetch('/api/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ [settingsKey]: value }),
  });
}

export function createSyncedStore<T>(opts: SyncedStoreOptions<T>): SyncedStore<T> {
  const push = opts.push ?? defaultPush;
  const localOrigin = opts.isLocalOrigin ?? isLocalOrigin;
  const debounceMs = opts.debounceMs ?? 300;
  const settleMs = opts.settleMs ?? 1000;

  let current: T = read();
  let serialized = JSON.stringify(current);
  // Whether a local change may be pushed: the server's copy is known to exist,
  // or this origin is the one allowed to create it.
  let canPush = false;
  let dirty = false;
  let ignoreUntil = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();

  function read(): T {
    try {
      const raw = localStorage.getItem(opts.storageKey);
      return raw ? (JSON.parse(raw) as T) : opts.empty;
    } catch {
      return opts.empty;
    }
  }

  function commit(next: T, nextSerialized: string): void {
    current = next;
    serialized = nextSerialized;
    try { localStorage.setItem(opts.storageKey, nextSerialized); } catch { /* quota */ }
    for (const fn of listeners) fn();
  }

  function schedulePush(): void {
    dirty = true;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const sent = serialized;
      push(opts.settingsKey, current)
        .catch(() => { /* next change or reload retries */ })
        .finally(() => {
          // A newer change is already queued behind its own timer.
          if (serialized !== sent) return;
          dirty = false;
          ignoreUntil = Date.now() + settleMs;
        });
    }, debounceMs);
  }

  return {
    get: () => current,
    set(next) {
      const nextSerialized = JSON.stringify(next);
      if (nextSerialized === serialized) return;
      commit(next, nextSerialized);
      if (canPush) schedulePush();
    },
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    applyServer(value) {
      if (value === undefined) {
        if (canPush || !localOrigin()) return;
        canPush = true;
        if (!opts.isEmpty(current)) schedulePush();
        return;
      }
      canPush = true;
      if (dirty || Date.now() < ignoreUntil) return;
      const incoming = JSON.stringify(value);
      if (incoming !== serialized) commit(value, incoming);
    },
  };
}
