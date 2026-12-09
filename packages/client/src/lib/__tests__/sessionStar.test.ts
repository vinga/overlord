import { describe, it, expect } from 'vitest';
import type { OfficeSnapshot, Session } from '../../types';
import { applySessionStar, roomsForStarred } from '../sessionStar';

const room = (id: string) => ({ id });

describe('roomsForStarred', () => {
  it('keeps the shown rooms in their order and appends the rest', () => {
    const shown = [room('b'), room('a')];
    const all = [room('a'), room('hidden'), room('b')];
    expect(roomsForStarred(shown, all).map(r => r.id)).toEqual(['b', 'a', 'hidden']);
  });

  it('falls back to the shown rooms when the full list is not given', () => {
    expect(roomsForStarred([room('a')], undefined).map(r => r.id)).toEqual(['a']);
  });
});

it('updates carousel membership after a confirmed star without waiting for WebSocket', () => {
  const one = { sessionId: 'one', starred: false } as Session;
  const two = { sessionId: 'two', starred: true } as Session;
  const snapshot = { rooms: [{ id: 'r', sessions: [one, two] }] } as unknown as OfficeSnapshot;
  const next = applySessionStar(snapshot, 'one', true);
  expect(next.rooms[0].sessions.filter(s => s.starred).map(s => s.sessionId)).toEqual(['one', 'two']);
  expect(next.rooms[0].sessions[1]).toBe(two);
  expect(applySessionStar(next, 'one', true)).toBe(next);
  expect(applySessionStar(next, 'one', false).rooms[0].sessions[0].starred).toBe(false);
});
