import { describe, it, expect } from 'vitest';
import { waitingSessions, nextWaiting, isWaiting } from '../useWaitingSessions';
import type { OfficeSnapshot, Session } from '../../types';

const s = (id: string, over: Partial<Session>): Session =>
  ({ sessionId: id, overlordId: id, state: 'working', lastActivity: '2026-01-01T10:00:00Z', ...over } as Session);
const snap = (...sessions: Session[]) => ({ rooms: [{ id: 'r', sessions }] } as unknown as OfficeSnapshot);

describe('waiting sessions', () => {
  it('counts questions, permission prompts and unread finished turns only', () => {
    expect(isWaiting(s('a', { state: 'waiting' }))).toBe(true);
    expect(isWaiting(s('b', { state: 'waiting', review: 'read' } as Partial<Session>))).toBe(false);
    expect(isWaiting(s('c', { needsPermission: true }))).toBe(true);
    expect(isWaiting(s('d', { pendingQuestion: {} as Session['pendingQuestion'], questionStale: true }))).toBe(false);
    expect(isWaiting(s('e', { state: 'closed' }))).toBe(false);
    expect(isWaiting(s('f', { state: 'waiting', sessionType: 'raw' }))).toBe(false);
  });

  it('puts asks first, then the longest-waiting, and Alt+N cycles through them', () => {
    const list = waitingSessions(snap(
      s('late', { state: 'waiting', lastActivity: '2026-01-01T10:05:00Z' }),
      s('early', { state: 'waiting', lastActivity: '2026-01-01T09:00:00Z' }),
      s('perm', { needsPermission: true, lastActivity: '2026-01-01T10:10:00Z' }),
      s('busy', { state: 'working' }),
    ));
    expect(list.map(x => x.sessionId)).toEqual(['perm', 'early', 'late']);
    expect(nextWaiting(list, null)?.sessionId).toBe('perm');
    expect(nextWaiting(list, 'perm')?.sessionId).toBe('early');
    expect(nextWaiting(list, 'late')?.sessionId).toBe('perm');
    expect(nextWaiting([], 'x')).toBeUndefined();
  });
});
