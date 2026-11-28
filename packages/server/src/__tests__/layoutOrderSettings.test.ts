import { describe, it, expect } from 'vitest';
import { sanitize } from '../session/globalSettingsStore.js';

describe('sanitize — shared room and session order', () => {
  it('keeps a list of room ids, dropping junk and duplicates', () => {
    const out = sanitize({ roomsListOrder: ['a', 'b', 'a', '', 7, null] as unknown as string[] });
    expect(out.roomsListOrder).toEqual(['a', 'b']);
  });

  it('keeps an empty list — it is a value, not "unset"', () => {
    expect(sanitize({ roomsListOrder: [] }).roomsListOrder).toEqual([]);
  });

  it('ignores a non-array room order', () => {
    expect(sanitize({ roomsListOrder: 'a,b' as unknown as string[] })).not.toHaveProperty('roomsListOrder');
  });

  it('caps the room order at 500 entries', () => {
    const many = Array.from({ length: 600 }, (_, i) => `room-${i}`);
    expect(sanitize({ roomsListOrder: many }).roomsListOrder).toHaveLength(500);
  });

  it('keeps per-room session order and drops malformed rooms', () => {
    const out = sanitize({
      roomSessionOrder: { overlord: ['ovr-1', 'ovr-2'], broken: 'nope', '': ['x'] } as unknown as Record<string, string[]>,
    });
    expect(out.roomSessionOrder).toEqual({ overlord: ['ovr-1', 'ovr-2'] });
  });

  it('ignores an array passed as the session order map', () => {
    expect(sanitize({ roomSessionOrder: [] as unknown as Record<string, string[]> })).not.toHaveProperty('roomSessionOrder');
  });
});
