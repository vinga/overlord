import { describe, it, expect } from 'vitest';
import { dropBeforeFloor, trimItemText } from '../conversationTrim';

describe('dropBeforeFloor', () => {
  const items = [{ timestamp: '2026-11-11T10:00:00.000Z' }, { timestamp: '2026-12-11T10:00:00.000Z' }, {}];

  it('returns the same array when there is no floor or nothing older', () => {
    expect(dropBeforeFloor(items, '')).toBe(items);
    expect(dropBeforeFloor(items, '2026-01-01T00:00:00.000Z')).toBe(items);
  });

  it('drops items older than the floor, keeps undated ones', () => {
    expect(dropBeforeFloor(items, '2026-12-11T10:00:00.000Z')).toEqual([items[1], items[2]]);
  });
});

describe('trimItemText', () => {
  it('is enabled only when there is something to clear', () => {
    expect(trimItemText({ turnsRemoved: 3 }, 7, false)).toMatchObject({ hint: '3 turns', enabled: true });
    expect(trimItemText({ turnsRemoved: 1 }, 30, false)).toMatchObject({ hint: '1 turn', enabled: true });
    expect(trimItemText({ turnsRemoved: 0, reason: 'nothing-older' }, 7, false)).toMatchObject({ hint: 'nothing', enabled: false });
    expect(trimItemText({ turnsRemoved: 0, reason: 'everything-older' }, 7, false)).toMatchObject({ hint: 'all of it', enabled: false });
    expect(trimItemText(undefined, 7, false)).toMatchObject({ hint: '…', enabled: false });
    expect(trimItemText(null, 7, false).enabled).toBe(false);
  });

  it('is off while the agent works, whatever the preview says', () => {
    expect(trimItemText({ turnsRemoved: 3 }, 7, true)).toMatchObject({ hint: 'busy', enabled: false });
  });

  it('warns about a surviving /compact summary', () => {
    expect(trimItemText({ turnsRemoved: 2, keptHasCompactSummary: true }, 7, false).title).toContain('/compact summary');
  });
});
