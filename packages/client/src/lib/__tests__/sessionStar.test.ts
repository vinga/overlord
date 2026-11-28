import { describe, it, expect } from 'vitest';
import { roomsForStarred } from '../sessionStar';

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
