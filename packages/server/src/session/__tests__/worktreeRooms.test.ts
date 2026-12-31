import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { homeRoomCwd, sessionRoomCwd } from '../roomConfig.js';
import { globalSettingsStore } from '../globalSettingsStore.js';
import { clearWorktreeCache, worktreeMainFolder } from '../../git/worktrees.js';

let tmp = '', repo = '', wt = '';
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' });

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-wtroom-')));
  repo = path.join(tmp, 'shop');
  wt = path.join(tmp, 'shop-plan');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'x');
  git(repo, 'worktree', 'add', '-q', '-b', 'plan', wt);
  fs.mkdirSync(path.join(wt, 'web'));
}, 30_000);
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => { clearWorktreeCache(); globalSettingsStore.patch({ groupWorktrees: true }); });

describe('rooms of worktree sessions', () => {
  it('puts a session that runs in a worktree into the room of its repo', () => {
    expect(worktreeMainFolder(wt)).toBe(repo);
    expect(homeRoomCwd({ cwd: wt })).toBe(repo);
    expect(homeRoomCwd({ cwd: repo })).toBe(repo);
    expect(homeRoomCwd({ cwd: path.join(wt, 'web') })).toBe(path.join(wt, 'web'));
    expect(homeRoomCwd({ cwd: tmp, worktreeBase: '/stale' })).toBe(tmp);
  });

  it("lets the user's move win, to the worktree's own room too", () => {
    expect(sessionRoomCwd({ cwd: wt, roomCwd: '/elsewhere' })).toBe('/elsewhere');
    expect(sessionRoomCwd({ cwd: wt, roomCwd: wt })).toBe(wt);
  });

  it('gives every worktree its own room when the setting is off', () => {
    globalSettingsStore.patch({ groupWorktrees: false });
    expect(homeRoomCwd({ cwd: wt, worktreeBase: repo })).toBe(wt);
  });

  it('asks the disk once per folder, not once per session in every snapshot', () => {
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    expect(worktreeMainFolder(plain)).toBeNull();
    fs.rmdirSync(plain);
    expect(worktreeMainFolder(plain)).toBeNull();
    clearWorktreeCache();
    expect(worktreeMainFolder(plain)).toBeUndefined();
  });

  it('keeps the session there after the worktree is deleted', () => {
    git(repo, 'worktree', 'remove', '--force', wt);
    clearWorktreeCache();
    expect(homeRoomCwd({ cwd: wt, worktreeBase: repo })).toBe(repo);
    expect(homeRoomCwd({ cwd: wt })).toBe(wt);
  });
});
