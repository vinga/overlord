import { describe, it, expect } from 'vitest';
import { selectStaleSessions } from '../session/staleSessions.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-11-28T12:00:00.000Z');

interface S { sessionId: string; state: string; sessionType?: string; ptyAlive?: boolean; age: number | null }
const s = (sessionId: string, over: Partial<S> = {}): S => ({ sessionId, state: 'closed', age: 100, ...over });
const mtime = (x: S) => (x.age === null ? null : NOW - x.age * DAY);
const ids = (list: S[], days = 60) => selectStaleSessions(list, days, mtime, NOW).map(r => r.session.sessionId);

describe('selectStaleSessions', () => {
  it('selects a closed session untouched for longer than the window', () => {
    expect(ids([s('old'), s('recent', { age: 10 })])).toEqual(['old']);
  });

  it('never selects a session that is not closed', () => {
    expect(ids([s('w', { state: 'working' }), s('a', { state: 'waiting' }), s('t', { state: 'thinking' })])).toEqual([]);
  });

  it('never selects a session with a live terminal', () => {
    expect(ids([s('pty', { ptyAlive: true })])).toEqual([]);
  });

  it('never selects a note', () => {
    expect(ids([s('note', { sessionType: 'note' })])).toEqual([]);
  });

  it('never selects a session whose transcript age is unknown', () => {
    expect(ids([s('gone', { age: null })])).toEqual([]);
    expect(selectStaleSessions([s('nan')], 60, () => NaN, NOW)).toEqual([]);
  });

  it('does not select a session exactly on the cutoff', () => {
    expect(ids([s('edge', { age: 60 })])).toEqual([]);
  });

  it('follows the chosen window and reports the transcript time', () => {
    const list = [s('a', { age: 45 })];
    expect(ids(list, 30)).toEqual(['a']);
    expect(ids(list, 90)).toEqual([]);
    expect(selectStaleSessions(list, 30, mtime, NOW)[0].lastTouchedAt).toBe(NOW - 45 * DAY);
  });
});
