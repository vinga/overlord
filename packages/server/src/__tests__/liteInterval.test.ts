import { describe, expect, it } from 'vitest';
import { clampLiteInterval } from '../api/wsClientState.js';

describe('phone update interval', () => {
  it('accepts a preference from the connection URL or a live message', () => {
    expect(clampLiteInterval('15000')).toBe(15000);
    expect(clampLiteInterval(30000)).toBe(30000);
  });
  it('keeps untrusted clients within the supported update rate', () => {
    for (const value of [null, undefined, '', 'bad', NaN, Infinity, {}, -1, 100]) {
      expect(clampLiteInterval(value)).toBe(2000);
    }
    expect(clampLiteInterval(999999999)).toBe(300000);
  });
});

import { afterEach, vi } from 'vitest';
import type { Session } from '../types.js';
import { isLiteBusy, scheduleLiteUpdate, type LiteClient } from '../api/wsClientState.js';
afterEach(() => vi.useRealTimers());
const client = (autoUpdates = true): LiteClient => ({
  autoUpdates, minIntervalMs: 2000, feedLimit: 60, lastSentAt: 0, lastPayload: '', timer: null,
});
it('slows idle traffic but wakes immediately when work starts or finishes', () => {
  vi.useFakeTimers(); vi.setSystemTime(0);
  const lite = client();
  const send = vi.fn(() => { lite.lastSentAt = Date.now(); });
  scheduleLiteUpdate(lite, false, send);
  vi.advanceTimersByTime(5000);
  expect(send).not.toHaveBeenCalled();
  scheduleLiteUpdate(lite, true, send);
  expect(send).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(500);
  scheduleLiteUpdate(lite, false, send);
  expect(send).toHaveBeenCalledTimes(2);
  scheduleLiteUpdate(lite, false, send);
  vi.advanceTimersByTime(29999);
  expect(send).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1);
  expect(send).toHaveBeenCalledTimes(3);
});
it('keeps the manual interval while active or idle', () => {
  vi.useFakeTimers(); vi.setSystemTime(0);
  const lite = { ...client(false), minIntervalMs: 15000 };
  const send = vi.fn();
  scheduleLiteUpdate(lite, false, send);
  vi.advanceTimersByTime(5000);
  scheduleLiteUpdate(lite, true, send);
  vi.advanceTimersByTime(9999);
  expect(send).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(send).toHaveBeenCalledOnce();
});
it('uses the focused conversation, or all agents on the list, to determine activity', () => {
  const sessions = [
    { sessionId: 'one', overlordId: 'ovr-one', sessionType: 'embedded', state: 'waiting' },
    { sessionId: 'two', overlordId: 'ovr-two', sessionType: 'embedded', state: 'working' },
  ] as Session[];
  expect(isLiteBusy(sessions, 'ovr-one')).toBe(false);
  expect(isLiteBusy([{ ...sessions[1], starred: true }], 'ovr-one')).toBe(true);
  expect(isLiteBusy(sessions, 'two')).toBe(true);
  expect(isLiteBusy(sessions)).toBe(true);
  expect(isLiteBusy([{ ...sessions[1], needsPermission: true }])).toBe(false);
  expect(isLiteBusy([{ ...sessions[1], sessionType: 'raw' }])).toBe(false);
});
