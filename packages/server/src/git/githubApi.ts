import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** GET a GitHub REST path (`/repos/o/r/pulls`, `/user`, …) and parse the JSON.
 *
 *  `gh api` first. When gh is not installed (`spawn gh ENOENT`) the request goes
 *  straight to api.github.com with a token picked per repo the way `git push`
 *  picks one: GH_TOKEN / GITHUB_TOKEN, else `git credential fill` for this
 *  repo's URL (run in the session's cwd so per-repo config and the remote's
 *  `user@` apply), else anonymous (public repos only). */

export interface GhGetOptions {
  /** Query parameters; sent as `-f k=v` to gh, as the query string to fetch. */
  params?: Array<[string, string]>;
  /** Session folder: gh runs there and the git credential lookup reads its config. */
  cwd?: string;
  timeout?: number;
  maxBuffer?: number;
  /** Repo the token must work for, when `path` doesn't start with /repos/o/r. */
  repo?: { owner: string; repo: string };
}

const API = 'https://api.github.com';
const ACCEPT = 'application/vnd.github+json';

/** Set once gh is found missing, so polls don't spawn a failing gh every time. */
let ghMissing = false;

export async function ghApiGet<T>(path: string, opts: GhGetOptions = {}): Promise<T> {
  const { params = [], cwd, timeout = 8000, maxBuffer = 4 * 1024 * 1024 } = opts;
  if (!ghMissing) {
    const args = ['api', '-X', 'GET', '-H', `Accept: ${ACCEPT}`, path];
    for (const [k, v] of params) args.push('-f', `${k}=${v}`);
    try {
      const { stdout } = await execFileAsync('gh', args, { cwd, timeout, maxBuffer });
      return JSON.parse(stdout) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      ghMissing = true;
    }
  }
  return restGet<T>(path, params, opts.repo ?? repoFromPath(path), cwd, timeout);
}

async function restGet<T>(
  path: string,
  params: Array<[string, string]>,
  repo: { owner: string; repo: string } | null,
  cwd: string | undefined,
  timeout: number,
): Promise<T> {
  const qs = params.length ? `${path.includes('?') ? '&' : '?'}${new URLSearchParams(params)}` : '';
  const url = `${API}${path}${qs}`;
  const send = async (token: string | null) => fetch(url, {
    headers: {
      Accept: ACCEPT,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'overlord',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(timeout),
  });

  const key = await tokenKey(repo, cwd);
  let token = await resolveToken(key, repo, cwd);
  let res = await send(token);
  if (res.status === 401 && token) {
    // Stale cached token (revoked / rotated): look it up again once.
    tokenCache.delete(key);
    token = await resolveToken(key, repo, cwd);
    res = await send(token);
  } else if (res.status === 404 && token) {
    // A private repo the cached token cannot see reads as 404, not 401: the
    // folder's credential may have moved to another account since it was
    // cached. Look it up again; resend only when it changed.
    tokenCache.delete(key);
    const fresh = await resolveToken(key, repo, cwd);
    if (fresh && fresh !== token) {
      token = fresh;
      res = await send(token);
    }
  }
  if (!res.ok) {
    const hint = !token && (res.status === 404 || res.status === 401)
      ? ' (GitHub CLI not installed and no GitHub token found)'
      : '';
    throw new Error(`GitHub API ${res.status} ${res.statusText}${hint}`);
  }
  return (await res.json()) as T;
}

function repoFromPath(path: string): { owner: string; repo: string } | null {
  const m = path.match(/^\/repos\/([^/]+)\/([^/?]+)/);
  return m ? { owner: m[1], repo: m[2] } : null;
}

// ── Token per repo ───────────────────────────────────────────────────────────

/** `[user@]owner/repo` → token (null = none found). Process lifetime; a 401 evicts. */
const tokenCache = new Map<string, string | null>();
/** cwd → `user` from an `https://user@github.com/…` origin ('' when none). */
const remoteUserCache = new Map<string, string>();

async function remoteUser(cwd: string | undefined): Promise<string> {
  if (!cwd) return '';
  const hit = remoteUserCache.get(cwd);
  if (hit !== undefined) return hit;
  let user = '';
  try {
    const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], { cwd, timeout: 5000 });
    user = parseRemoteUser(stdout.trim());
  } catch { /* no origin: no user */ }
  remoteUserCache.set(cwd, user);
  return user;
}

export function parseRemoteUser(url: string): string {
  const m = url.match(/^https?:\/\/([^@/:]+)(?::[^@/]*)?@github\.com\//i);
  return m ? decodeURIComponent(m[1]) : '';
}

async function tokenKey(repo: { owner: string; repo: string } | null, cwd: string | undefined): Promise<string> {
  const user = await remoteUser(cwd);
  const where = repo ? `${repo.owner}/${repo.repo}`.toLowerCase() : '*';
  return user ? `${user}@${where}` : where;
}

async function resolveToken(
  key: string,
  repo: { owner: string; repo: string } | null,
  cwd: string | undefined,
): Promise<string | null> {
  const env = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (env) return env;
  if (tokenCache.has(key)) return tokenCache.get(key) ?? null;
  const user = await remoteUser(cwd);
  const token = await gitCredentialFill(repo, user, cwd);
  tokenCache.set(key, token);
  return token;
}

/** Ask git for the github.com credential of this repo, as `git push` would.
 *  Never prompts: terminal and GCM UI prompts are off, and it times out. */
export function gitCredentialFill(
  repo: { owner: string; repo: string } | null,
  user: string,
  cwd: string | undefined,
): Promise<string | null> {
  return new Promise(resolve => {
    let out = '';
    let done = false;
    const finish = (v: string | null) => { if (!done) { done = true; resolve(v); } };
    let child;
    try {
      child = spawn('git', ['credential', 'fill'], {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' },
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch { finish(null); return; }
    const timer = setTimeout(() => { child.kill(); finish(null); }, 5000);
    child.on('error', () => { clearTimeout(timer); finish(null); });
    child.stdout.on('data', d => { out += d; });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) { finish(null); return; }
      const m = out.match(/^password=(.+)$/m);
      finish(m ? m[1].trim() : null);
    });
    const lines = ['protocol=https', 'host=github.com'];
    if (repo) lines.push(`path=${repo.owner}/${repo.repo}.git`);
    if (user) lines.push(`username=${user}`);
    child.stdin.end(lines.join('\n') + '\n\n');
  });
}

// ── Login per repo account ───────────────────────────────────────────────────

const loginCache = new Map<string, string>();

/** Login of the account that answers for this repo (gh's active account when gh
 *  is installed). Only a success is cached, so a transient failure retries. */
export async function getGithubLogin(cwd: string, repo: { owner: string; repo: string }): Promise<string | null> {
  const key = ghMissing ? await tokenKey(repo, cwd) : 'gh';
  const hit = loginCache.get(key);
  if (hit) return hit;
  try {
    const u = await ghApiGet<{ login?: string }>('/user', { cwd, repo, timeout: 5000 });
    const login = u.login?.trim();
    if (!login) return null;
    // gh may have just been found missing: store under the key that applies now.
    loginCache.set(ghMissing ? await tokenKey(repo, cwd) : 'gh', login);
    return login;
  } catch {
    return null;
  }
}

/** Test hook. */
export function __resetGithubApi(): void {
  ghMissing = false;
  tokenCache.clear();
  remoteUserCache.clear();
  loginCache.clear();
}
