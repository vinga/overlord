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

/** A failed fetch is tried once more after this long: another fetcher of the
 *  same checkout (an IDE, another session, a panel's background fetch) holding
 *  a ref lock, or a network blip, fails one run and clears by the next. */
export const FETCH_RETRY_DELAY_MS = 2_000;

/** One `git fetch` run: null on success, else the error. */
function fetchOnce(cwd: string, timeoutMs: number): Promise<{ error: string; timedOut: boolean } | null> {
  return new Promise((resolve) => {
    execFile('git', ['fetch', '--quiet'], {
      cwd,
      timeout: timeoutMs,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes' },
    }, (err, _stdout, stderr) => {
      if (!err) return resolve(null);
      if (err.killed) return resolve({ error: `git fetch timed out after ${Math.round(timeoutMs / 1000)} s`, timedOut: true });
      resolve({ error: String(stderr || err.message).trim(), timedOut: false });
    });
  });
}

/** One `git fetch` of the checkout's default remote; never prompts. Resolves to
 *  null on success, else a one-line error. A failure (not a timeout) is retried
 *  once; failures are logged in full. Concurrent calls for a cwd share one run. */
export function gitFetch(cwd: string, timeoutMs = 30_000, retryDelayMs = FETCH_RETRY_DELAY_MS): Promise<string | null> {
  const running = inFlight.get(cwd);
  if (running) return running;
  const p = (async () => {
    let failed = await fetchOnce(cwd, timeoutMs);
    if (failed && !failed.timedOut) {
      console.warn(`[git-fetch] ${cwd}: ${failed.error} (retrying in ${retryDelayMs} ms)`);
      await new Promise((r) => setTimeout(r, retryDelayMs));
      failed = await fetchOnce(cwd, timeoutMs);
    }
    if (!failed) return null;
    console.warn(`[git-fetch] ${cwd}: failed: ${failed.error}`);
    const line = failed.error.split('\n').filter(Boolean).pop() ?? 'git fetch failed';
    return line.slice(0, 200);
  })().finally(() => { inFlight.delete(cwd); });
  inFlight.set(cwd, p);
  return p;
}
