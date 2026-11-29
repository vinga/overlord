import { describe, expect, it } from 'vitest';
import { findRoomMismatch, suggestRoom, type RoomOption } from '../roomMismatch';
import type { WorkRow } from '../workRows';

const pr = (repo: string, number: number, headRef?: string): WorkRow =>
  ({ repo, ref: `${repo}#${number}`, number, meta: headRef ? { headRef } : undefined });

describe('findRoomMismatch', () => {
  it('is null without a room repo', () => {
    expect(findRoomMismatch([pr('h/des', 900)], undefined)).toBeNull();
  });
  it('is null without own PRs', () => {
    expect(findRoomMismatch([], 'h/ps')).toBeNull();
    expect(findRoomMismatch([{ repo: 'h/des', branch: 'b' }], 'h/ps')).toBeNull();
  });
  it('is null when any own PR is in the room repo, case-insensitive', () => {
    expect(findRoomMismatch([pr('h/des', 900), pr('H/PS', 1)], 'h/ps')).toBeNull();
  });
  it('names the leading own PR when all are elsewhere', () => {
    const m = findRoomMismatch([pr('h/des', 900), pr('h/other', 2)], 'h/ps');
    expect(m?.pr.number).toBe(900);
    expect(m?.roomRepo).toBe('h/ps');
  });
});

describe('suggestRoom', () => {
  const rooms: RoomOption[] = [
    { id: 'b', name: 'des-b', cwd: '/b', repo: 'h/des', gitBranch: 'other' },
    { id: 'a', name: 'des-a', cwd: '/a', repo: 'h/des', gitBranch: 'main' },
    { id: 'c', name: 'des-c', cwd: '/c', repo: 'h/DES', gitBranch: 'feat' },
    { id: 'p', name: 'ps', cwd: '/p', repo: 'h/ps' },
  ];
  it('prefers the room on the PR head branch', () => {
    expect(suggestRoom(pr('h/des', 1, 'feat'), rooms, '/p')?.cwd).toBe('/c');
  });
  it('falls back to the first match by name', () => {
    expect(suggestRoom(pr('h/des', 1, 'nope'), rooms, '/p')?.cwd).toBe('/a');
  });
  it('never suggests the current room, nor another repo', () => {
    expect(suggestRoom(pr('h/ps', 1), rooms, '/p')).toBeUndefined();
    expect(suggestRoom(pr('h/zzz', 1), rooms, '/p')).toBeUndefined();
  });
});
