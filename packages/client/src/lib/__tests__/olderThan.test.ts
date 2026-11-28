import { describe, it, expect } from 'vitest';
import { groupByRoom, roomLabel, selectOldArchives, selectOldPlans } from '../olderThan';

const NOW = Date.parse('2026-11-26T12:00:00.000Z');
const daysAgo = (d: number) => new Date(NOW - d * 24 * 60 * 60 * 1000).toISOString();

describe('selectOldPlans', () => {
  it('keeps plans updated within the window', () => {
    const plans = [{ id: 'a', updatedAt: daysAgo(1) }, { id: 'b', updatedAt: daysAgo(59) }];
    expect(selectOldPlans(plans, 60, NOW)).toEqual([]);
  });

  it('selects plans older than the window, whatever their status', () => {
    const plans = [
      { id: 'new', status: 'active', updatedAt: daysAgo(10) },
      { id: 'old-active', status: 'active', updatedAt: daysAgo(61) },
      { id: 'old-done', status: 'done', updatedAt: daysAgo(200) },
    ];
    expect(selectOldPlans(plans, 60, NOW).map(p => p.id)).toEqual(['old-active', 'old-done']);
  });

  it('does not select a plan exactly on the cutoff', () => {
    expect(selectOldPlans([{ updatedAt: daysAgo(60) }], 60, NOW)).toEqual([]);
  });

  it('never selects a plan with an unparseable date', () => {
    expect(selectOldPlans([{ updatedAt: '' }, { updatedAt: 'garbage' }], 60, NOW)).toEqual([]);
  });

  it('follows the chosen window', () => {
    const plans = [{ id: 'a', updatedAt: daysAgo(45) }];
    expect(selectOldPlans(plans, 30, NOW)).toHaveLength(1);
    expect(selectOldPlans(plans, 90, NOW)).toHaveLength(0);
  });
});

describe('selectOldArchives', () => {
  const ids = (entries: Array<{ id: string }>) => entries.map(e => e.id);

  it('counts from archivedAt when the session was never opened', () => {
    const entries = [
      { id: 'old', archivedAt: daysAgo(100) },
      { id: 'recent', archivedAt: daysAgo(10) },
    ];
    expect(ids(selectOldArchives(entries, 60, NOW))).toEqual(['old']);
  });

  it('spares an old archive that was opened within the window', () => {
    const entries = [
      { id: 'opened-recently', archivedAt: daysAgo(300), lastOpenedAt: daysAgo(5) },
      { id: 'opened-long-ago', archivedAt: daysAgo(300), lastOpenedAt: daysAgo(90) },
    ];
    expect(ids(selectOldArchives(entries, 60, NOW))).toEqual(['opened-long-ago']);
  });

  it('never selects notes', () => {
    const entries = [{ id: 'note', archivedAt: daysAgo(400), sessionType: 'note' }];
    expect(selectOldArchives(entries, 60, NOW)).toEqual([]);
  });

  it('never selects an entry with an unparseable archive date', () => {
    const entries = [{ id: 'x', archivedAt: 'garbage' }, { id: 'y', archivedAt: '', lastOpenedAt: daysAgo(300) }];
    expect(selectOldArchives(entries, 60, NOW)).toEqual([]);
  });

  it('falls back to archivedAt when lastOpenedAt is unparseable', () => {
    const entries = [{ id: 'x', archivedAt: daysAgo(100), lastOpenedAt: 'garbage' }];
    expect(ids(selectOldArchives(entries, 60, NOW))).toEqual(['x']);
  });
});

describe('groupByRoom', () => {
  it('groups by room, biggest first, ties by name', () => {
    const items = [{ id: 1, r: 'b' }, { id: 2, r: 'a' }, { id: 3, r: 'c' }, { id: 4, r: 'c' }];
    const groups = groupByRoom(items, i => i.r);
    expect(groups.map(g => [g.room, g.items.map(i => i.id)])).toEqual([['c', [3, 4]], ['a', [2]], ['b', [1]]]);
  });

  it('returns nothing for no items', () => {
    expect(groupByRoom([], () => 'x')).toEqual([]);
  });
});

describe('roomLabel', () => {
  it('is the last folder of the path', () => {
    expect(roomLabel('/Users/me/IdeaProjects/overlord')).toBe('overlord');
    expect(roomLabel('/Users/me/IdeaProjects/overlord/')).toBe('overlord');
    expect(roomLabel('C:\\work\\repo')).toBe('repo');
  });
});
