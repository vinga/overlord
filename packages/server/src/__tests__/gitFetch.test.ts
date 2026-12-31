import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import { join } from 'path';
import { execFileSync } from 'child_process';
import { AUTO_FETCH_MIN_AGE_MS, autoFetchSkipReason, gitFetch, readLastFetch } from '../git/gitFetch.js';
import { readGitAhead } from '../git/gitStatus.js';

// Real repos: a bare "remote", a seed that pushes to it, a clone that fetches.
let sandbox: string;
let seed: string;
let clone: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { stdio: 'pipe' });

const commit = (n: string) => {
  fs.writeFileSync(join(seed, 'a.txt'), n);
  git(seed, 'commit', '-qam', n);
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
};

beforeAll(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'ovr-gitfetch-')));
  const remote = join(sandbox, 'remote.git');
  seed = join(sandbox, 'seed');
  clone = join(sandbox, 'clone');
  // Not `init -b main`: Git before 2.28 does not know it.
  git(sandbox, 'init', '-q', '--bare', remote);
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(sandbox, 'clone', '-q', remote, seed);
  fs.writeFileSync(join(seed, 'a.txt'), '1');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'one');
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
  git(sandbox, 'clone', '-q', remote, clone);
});

afterAll(() => { fs.rmSync(sandbox, { recursive: true, force: true }); });

describe('readLastFetch / gitFetch', () => {
  it('knows no fetch in a fresh clone or outside a repo', () => {
    expect(readLastFetch(clone)).toBeNull();
    expect(readLastFetch(sandbox)).toBeNull();
  });

  it('fetches: the clone sees the remote move, and the fetch time is now', async () => {
    commit('2');
    commit('3');
    expect((await readGitAhead(clone))?.behind).toBe(0);
    const before = Date.now() - 2000;
    expect(await gitFetch(clone)).toBeNull();
    expect((await readGitAhead(clone))?.behind).toBe(2);
    expect(readLastFetch(clone)).toBeGreaterThanOrEqual(before);
  });

  it('reads the fetch time from a subfolder', () => {
    fs.mkdirSync(join(clone, 'pkg', 'deep'), { recursive: true });
    expect(readLastFetch(join(clone, 'pkg', 'deep'))).toBe(readLastFetch(clone));
  });

  it('a linked worktree sees a fetch made in the main checkout', () => {
    const wt = join(sandbox, 'wt');
    git(clone, 'worktree', 'add', '-q', '-b', 'side', wt);
    expect(readLastFetch(wt)).toBe(readLastFetch(clone));
  });

  it('shares one run between concurrent calls', async () => {
    const a = gitFetch(clone);
    expect(gitFetch(clone)).toBe(a);
    expect(await a).toBeNull();
  });

  it('reports a failed fetch in one line and does not count it as a fetch', async () => {
    const broken = join(sandbox, 'broken');
    git(sandbox, 'clone', '-q', join(sandbox, 'remote.git'), broken);
    git(broken, 'remote', 'set-url', 'origin', join(sandbox, 'gone.git'));
    const error = await gitFetch(broken, 30_000, 0);
    expect(error).toBeTruthy();
    expect(error).not.toContain('\n');
    expect(readLastFetch(broken)).toBeNull();
  });

  it('retries a failed fetch once: a failure that clears in between is no failure', async () => {
    const flaky = join(sandbox, 'flaky');
    git(sandbox, 'clone', '-q', join(sandbox, 'remote.git'), flaky);
    git(flaky, 'remote', 'set-url', 'origin', join(sandbox, 'gone.git'));
    const run = gitFetch(flaky, 30_000, 1_500);
    // The first run fails fast on the missing remote; fix it before the retry.
    setTimeout(() => git(flaky, 'remote', 'set-url', 'origin', join(sandbox, 'remote.git')), 700);
    expect(await run).toBeNull();
    expect(readLastFetch(flaky)).not.toBeNull();
  }, 90_000);
});

describe('autoFetchSkipReason', () => {
  const now = 1_800_000_000_000;
  it('runs when never fetched or over an hour old', () => {
    expect(autoFetchSkipReason(null, now, undefined)).toBeNull();
    expect(autoFetchSkipReason(now - AUTO_FETCH_MIN_AGE_MS, now, undefined)).toBeNull();
  });
  it('skips a checkout fetched within the hour', () => {
    expect(autoFetchSkipReason(now - AUTO_FETCH_MIN_AGE_MS + 1, now, undefined)).toBe('fresh');
  });
  it('is off with the kill switch', () => {
    expect(autoFetchSkipReason(null, now, '0')).toBe('disabled');
    expect(autoFetchSkipReason(null, now, 'FALSE')).toBe('disabled');
    expect(autoFetchSkipReason(null, now, '1')).toBeNull();
  });
});
