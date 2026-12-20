import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

// No real gh / git runs here. `gh` is missing (ENOENT) or answers from
// `state.ghStdout`; `git remote get-url` returns `state.remote`;
// `git credential fill` answers from `state.creds`, keyed by the request it got.
const state = {
  ghMissing: true,
  ghCalls: 0,
  ghStdout: '{}',
  remote: 'https://github.com/exampleorg/demo-service.git',
  creds: {} as Record<string, string>,
  credRequests: [] as Array<{ input: string; cwd?: string; env?: NodeJS.ProcessEnv }>,
};

vi.mock('node:child_process', () => ({
  execFile: (cmd: string, _args: string[], _opts: unknown, cb: (e: Error | null, r?: unknown) => void) => {
    if (cmd === 'git') { cb(null, { stdout: `${state.remote}\n` }); return; }
    state.ghCalls++;
    if (state.ghMissing) {
      const e = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
      cb(e);
      return;
    }
    cb(null, { stdout: state.ghStdout });
  },
  spawn: (_cmd: string, _args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv }) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter; stdin: { end: (s: string) => void }; kill: () => void;
    };
    child.stdout = new EventEmitter();
    child.kill = () => {};
    child.stdin = {
      end: (input: string) => {
        state.credRequests.push({ input, cwd: opts.cwd, env: opts.env });
        const key = Object.keys(state.creds).find(k => input.includes(k));
        setTimeout(() => {
          if (key) {
            child.stdout.emit('data', `protocol=https\nhost=github.com\nusername=x\npassword=${state.creds[key]}\n`);
            child.emit('close', 0);
          } else {
            child.emit('close', 128);
          }
        }, 0);
      },
    };
    return child;
  },
}));

const { ghApiGet, getGithubLogin, parseRemoteUser, __resetGithubApi } = await import('../githubApi.js');

type FetchCall = { url: string; auth?: string };
let fetchCalls: FetchCall[];
let fetchImpl: (url: string, auth?: string) => { status: number; body: unknown };

beforeEach(() => {
  __resetGithubApi();
  Object.assign(state, {
    ghMissing: true, ghCalls: 0, ghStdout: '{}',
    remote: 'https://github.com/exampleorg/demo-service.git',
    creds: {}, credRequests: [],
  });
  delete process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
  fetchCalls = [];
  fetchImpl = () => ({ status: 200, body: { ok: true } });
  vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
    const auth = init.headers.Authorization;
    fetchCalls.push({ url, auth });
    const r = fetchImpl(url, auth);
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      statusText: r.status === 404 ? 'Not Found' : r.status === 401 ? 'Unauthorized' : 'OK',
      json: async () => r.body,
    };
  });
});

afterEach(() => { vi.unstubAllGlobals(); });

describe('ghApiGet', () => {
  it('uses gh when it is installed', async () => {
    state.ghMissing = false;
    state.ghStdout = '{"via":"gh"}';
    expect(await ghApiGet('/repos/o/r/pulls/1')).toEqual({ via: 'gh' });
    expect(fetchCalls).toHaveLength(0);
  });

  it('falls back to the REST API with params when gh is missing, and stops trying gh', async () => {
    state.creds['path=exampleorg/demo-service.git'] = 'tok-repo';
    await ghApiGet('/repos/exampleorg/demo-service/pulls', {
      cwd: '/room', params: [['head', 'exampleorg:feat/x'], ['state', 'all']],
    });
    expect(fetchCalls[0].url).toBe('https://api.github.com/repos/exampleorg/demo-service/pulls?head=exampleorg%3Afeat%2Fx&state=all');
    expect(fetchCalls[0].auth).toBe('Bearer tok-repo');
    await ghApiGet('/repos/exampleorg/demo-service/pulls/2', { cwd: '/room' });
    expect(state.ghCalls).toBe(1);
  });

  it('keeps a query string already in the path', async () => {
    await ghApiGet('/repos/o/r/pulls/1/reviews?per_page=100');
    expect(fetchCalls[0].url).toBe('https://api.github.com/repos/o/r/pulls/1/reviews?per_page=100');
  });

  it('asks git for the credential of this repo, in its cwd, without prompts', async () => {
    state.remote = 'https://work-acct@github.com/exampleorg/demo-service.git';
    state.creds['username=work-acct'] = 'tok-work';
    await ghApiGet('/repos/exampleorg/demo-service/pulls/1', { cwd: '/room' });
    const req = state.credRequests[0];
    expect(req.cwd).toBe('/room');
    expect(req.input).toContain('host=github.com');
    expect(req.input).toContain('path=exampleorg/demo-service.git');
    expect(req.input).toContain('username=work-acct');
    expect(req.env?.GIT_TERMINAL_PROMPT).toBe('0');
    expect(req.env?.GCM_INTERACTIVE).toBe('never');
    expect(fetchCalls[0].auth).toBe('Bearer tok-work');
  });

  it('picks a different account per repo and caches each', async () => {
    state.creds['path=org-a/one.git'] = 'tok-a';
    state.creds['path=org-b/two.git'] = 'tok-b';
    await ghApiGet('/repos/org-a/one/pulls/1');
    await ghApiGet('/repos/org-b/two/pulls/1');
    await ghApiGet('/repos/org-a/one/pulls/2');
    expect(fetchCalls.map(c => c.auth)).toEqual(['Bearer tok-a', 'Bearer tok-b', 'Bearer tok-a']);
    expect(state.credRequests).toHaveLength(2);
  });

  it('GH_TOKEN overrides git credentials', async () => {
    process.env.GH_TOKEN = 'tok-env';
    state.creds['path='] = 'tok-git';
    await ghApiGet('/repos/o/r/pulls/1');
    expect(fetchCalls[0].auth).toBe('Bearer tok-env');
    expect(state.credRequests).toHaveLength(0);
  });

  it('goes anonymous with no token and explains a 404', async () => {
    fetchImpl = () => ({ status: 404, body: {} });
    await expect(ghApiGet('/repos/o/private/pulls/1')).rejects.toThrow(/404 Not Found.*no GitHub token/);
    expect(fetchCalls[0].auth).toBeUndefined();
  });

  it('re-reads the credential once after a 401', async () => {
    state.creds['path=o/r.git'] = 'old';
    fetchImpl = (_u, auth) => auth === 'Bearer old' ? { status: 401, body: {} } : { status: 200, body: {} };
    // Retry re-reads git, still gets the stale token: the call fails.
    await expect(ghApiGet('/repos/o/r/pulls/1')).rejects.toThrow(/401/);
    expect(state.credRequests).toHaveLength(2);
    state.creds['path=o/r.git'] = 'new';
    await ghApiGet('/repos/o/r/pulls/1');
    // cached old → 401 → git re-read gives new → 200
    expect(fetchCalls.map(c => c.auth)).toEqual(['Bearer old', 'Bearer old', 'Bearer old', 'Bearer new']);
  });

  it('after a 404 re-reads the credential, and resends only when it changed', async () => {
    state.creds['path=o/r.git'] = 'other-account';
    fetchImpl = (_u, auth) => auth === 'Bearer right' ? { status: 200, body: [] } : { status: 404, body: {} };
    // Same token again: no second request, the 404 stands.
    await expect(ghApiGet('/repos/o/r/pulls')).rejects.toThrow(/404/);
    expect(fetchCalls.map(c => c.auth)).toEqual(['Bearer other-account']);
    // The folder's credential now names the right account: picked up at once.
    state.creds['path=o/r.git'] = 'right';
    await ghApiGet('/repos/o/r/pulls');
    expect(fetchCalls.map(c => c.auth)).toEqual(['Bearer other-account', 'Bearer other-account', 'Bearer right']);
  });
});

describe('getGithubLogin', () => {
  it('returns the login of the account used for that repo', async () => {
    state.creds['path=o/r.git'] = 'tok';
    fetchImpl = url => ({ status: 200, body: url.endsWith('/user') ? { login: 'someone' } : {} });
    expect(await getGithubLogin('/room', { owner: 'o', repo: 'r' })).toBe('someone');
    expect(fetchCalls[0].auth).toBe('Bearer tok');
  });
});

describe('parseRemoteUser', () => {
  it('reads the user of an https remote only', () => {
    expect(parseRemoteUser('https://acct@github.com/o/r.git')).toBe('acct');
    expect(parseRemoteUser('https://acct:secret@github.com/o/r.git')).toBe('acct');
    expect(parseRemoteUser('https://github.com/o/r.git')).toBe('');
    expect(parseRemoteUser('git@github.com:o/r.git')).toBe('');
  });
});
