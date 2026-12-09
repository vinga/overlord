import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createSyncedStore } from '../syncedLayoutStore';

const KEY = 'test:order';

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    getItem: k => data.get(k) ?? null,
    setItem: (k, v) => { data.set(k, v); },
    removeItem: k => { data.delete(k); },
    clear: () => data.clear(),
    key: () => null,
    get length() { return data.size; },
  } as Storage;
}

function make(opts: { local: boolean; stored?: string[] }) {
  if (opts.stored) localStorage.setItem(KEY, JSON.stringify(opts.stored));
  const push = vi.fn(async () => {});
  const store = createSyncedStore<string[]>({
    storageKey: KEY,
    settingsKey: 'roomsListOrder',
    empty: [],
    isEmpty: v => v.length === 0,
    push,
    isLocalOrigin: () => opts.local,
    debounceMs: 10,
    settleMs: 50,
  });
  return { store, push };
}

describe('createSyncedStore', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('seeds the server from a loopback origin that has an order', async () => {
    const { store, push } = make({ local: true, stored: ['a', 'b'] });
    store.applyServer(undefined);
    await vi.advanceTimersByTimeAsync(20);
    expect(push).toHaveBeenCalledWith('roomsListOrder', ['a', 'b']);
  });

  it('never seeds the server from a remote origin', async () => {
    const { store, push } = make({ local: false, stored: ['b', 'a'] });
    store.applyServer(undefined);
    store.set(['b', 'a', 'c']);
    await vi.advanceTimersByTimeAsync(20);
    expect(push).not.toHaveBeenCalled();
    expect(store.get()).toEqual(['b', 'a', 'c']);
  });

  it('adopts the server order without pushing it back', async () => {
    const { store, push } = make({ local: false, stored: ['b', 'a'] });
    const seen = vi.fn();
    store.subscribe(seen);
    store.applyServer(['a', 'b']);
    await vi.advanceTimersByTimeAsync(20);
    expect(store.get()).toEqual(['a', 'b']);
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual(['a', 'b']);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  it('pushes a local change once the server copy is known, from any origin', async () => {
    const { store, push } = make({ local: false });
    store.applyServer(['a', 'b']);
    store.set(['b', 'a']);
    await vi.advanceTimersByTimeAsync(20);
    expect(push).toHaveBeenCalledWith('roomsListOrder', ['b', 'a']);
  });

  it('ignores a stale server value while its own change is in flight', async () => {
    const { store, push } = make({ local: true });
    store.applyServer(['a', 'b']);
    store.set(['b', 'a']);
    store.applyServer(['a', 'b']);            // snapshot built before the PATCH
    expect(store.get()).toEqual(['b', 'a']);
    await vi.advanceTimersByTimeAsync(20);    // push lands
    store.applyServer(['a', 'b']);            // late delivery inside settle window
    expect(store.get()).toEqual(['b', 'a']);
    expect(push).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60);
    store.applyServer(['c']);                 // a real change from another device
    expect(store.get()).toEqual(['c']);
  });

  it('collapses rapid changes into one push of the last value', async () => {
    const { store, push } = make({ local: true });
    store.applyServer(['a']);
    store.set(['a', 'b']);
    store.set(['a', 'b', 'c']);
    await vi.advanceTimersByTimeAsync(20);
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith('roomsListOrder', ['a', 'b', 'c']);
  });
});
