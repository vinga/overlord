import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** The git dirs that may hold this checkout's FETCH_HEAD: its own, and for a
 *  linked worktree also the main repo's (a fetch there moves the shared refs). */
function gitDirs(cwd: string): string[] {
  let dir = path.resolve(cwd);
  for (;;) {
    const dotGit = path.join(dir, '.git');
    let st: fs.Stats | null = null;
    try { st = fs.statSync(dotGit); } catch { /* keep walking up */ }
    if (st?.isDirectory()) return [dotGit];
    if (st?.isFile()) {
      const m = fs.readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/m);
      if (!m) return [];
      const own = path.resolve(dir, m[1].trim());
      try {
        const common = fs.readFileSync(path.join(own, 'commondir'), 'utf8').trim();
        return [own, path.resolve(own, common)];
      } catch {
        return [own];
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return [];
    dir = parent;
  }
}

/** When this checkout last fetched (ms), from FETCH_HEAD's mtime. No spawn.
 *  null = never fetched here, or not a git checkout. */
export function readLastFetch(cwd: string): number | null {
  let latest: number | null = null;
  try {
    for (const gitDir of gitDirs(cwd)) {
      try {
        // git truncates FETCH_HEAD when a fetch starts: an empty one is a fetch
        // that failed, not a fetch that happened.
        const st = fs.statSync(path.join(gitDir, 'FETCH_HEAD'));
        if (st.size > 0 && (latest === null || st.mtimeMs > latest)) latest = st.mtimeMs;
      } catch { /* no FETCH_HEAD in this one */ }
    }
  } catch { /* unreadable .git */ }
  return latest === null ? null : Math.round(latest);
}

/** An open panel's background fetch runs at most this often per checkout. */
export const AUTO_FETCH_MIN_AGE_MS = 60 * 60_000;

/** Why a background (`auto`) fetch should not run now; null = run it. */
export function autoFetchSkipReason(fetchedAt: number | null, now: number, toggle: string | undefined): 'disabled' | 'fresh' | null {
  if (toggle === '0' || toggle?.toLowerCase() === 'false') return 'disabled';
  if (fetchedAt !== null && now - fetchedAt < AUTO_FETCH_MIN_AGE_MS) return 'fresh';
  return null;
}

const inFlight = new Map<string, Promise<string | null>>();

/** One `git fetch` of the checkout's default remote; never prompts. Resolves to
 *  null on success, else a one-line error. Concurrent calls for a cwd share one run. */
export function gitFetch(cwd: string, timeoutMs = 30_000): Promise<string | null> {
  const running = inFlight.get(cwd);
  if (running) return running;
  const p = new Promise<string | null>((resolve) => {
    execFile('git', ['fetch', '--quiet'], {
      cwd,
      timeout: timeoutMs,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes' },
    }, (err, _stdout, stderr) => {
      if (!err) return resolve(null);
      const line = String(stderr || err.message).trim().split('\n').filter(Boolean).pop() ?? 'git fetch failed';
      resolve(err.killed ? `git fetch timed out after ${Math.round(timeoutMs / 1000)} s` : line.slice(0, 200));
    });
  }).finally(() => { inFlight.delete(cwd); });
  inFlight.set(cwd, p);
  return p;
}
