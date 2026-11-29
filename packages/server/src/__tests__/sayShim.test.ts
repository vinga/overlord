import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { mergeByTime } from '../session/stateManager.js';

const SHIM = path.resolve(__dirname, '../../../../bin/say');

// bin/say against a stub Overlord: the real `say` is a script that logs its args.
describe('bin/say shim', () => {
  let server: http.Server;
  let base = '';
  let muted = false;
  let lastMuteQuery = '';
  let posts: Array<Record<string, string>> = [];
  let dir = '';
  let realSay = '';
  let log = '';

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url?.startsWith('/api/speech/agent-muted')) { lastMuteQuery = req.url; res.end(JSON.stringify({ muted })); return; }
      if (req.url === '/api/speech/muted-say' && req.method === 'POST') {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => { posts.push(JSON.parse(body)); res.end('{"ok":true}'); });
        return;
      }
      res.statusCode = 404; res.end('{}');
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'say-shim-'));
    log = path.join(dir, 'log');
    realSay = path.join(dir, 'real-say');
    // SAY_SLOW=1: keeps "speaking" until killed, like a long sentence.
    // `-v ?` lists voices like the real say (a name with spaces, then Polish).
    fs.writeFileSync(realSay, `#!/bin/sh\nif [ "$1" = -v ] && [ "$2" = '?' ]; then printf 'Eddy (English (UK)) en_GB    # Hello\\nZosia               pl_PL    # Hi\\n'; exit 0; fi\necho "$@" >> "${log}"\n[ -n "$SAY_SLOW" ] && exec sleep 29.7\nexit 0\n`, { mode: 0o755 });
  });
  afterAll(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  beforeEach(() => { posts = []; fs.rmSync(log, { force: true }); });

  // Async: the stub server lives in this process, so spawnSync would starve it.
  const run = (args: string[], opts: { host?: string; input?: string; pty?: string; slow?: boolean } = {}) =>
    new Promise<{ status: number | null; stdout: string }>(resolve => {
      const p = spawn('bash', [SHIM, ...args], {
        env: {
          ...process.env, OVERLORD_HOST: opts.host ?? base, OVERLORD_REAL_SAY: realSay, OVERLORD_PTY_ID: opts.pty ?? 'pty-1',
          ...(opts.slow ? { SAY_SLOW: '1' } : {}),
        },
      });
      let stdout = '';
      p.stdout.on('data', c => { stdout += c; });
      p.on('close', status => resolve({ status, stdout }));
      p.stdin.end(opts.input ?? '');
    });
  const spoken = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');

  it('not muted: runs the real say with the same args, then reports what was heard', async () => {
    muted = false;
    expect((await run(['-v', 'Samantha', '[[volm 0.5]] hello'])).status).toBe(0);
    expect(spoken()).toBe('-v Samantha [[volm 0.5]] hello\n');
    // Reported in the background after the shim exits.
    for (let i = 0; i < 40 && posts.length === 0; i++) await new Promise(r => setTimeout(r, 50));
    expect(posts).toEqual([{ ptyId: 'pty-1', text: 'hello', heard: true }]);
  });

  it('the mute check carries the session id', async () => {
    muted = false;
    await run(['hi'], { pty: 'pty-42' });
    expect(lastMuteQuery).toBe('/api/speech/agent-muted?ptyId=pty-42');
    for (let i = 0; i < 40 && posts.length === 0; i++) await new Promise(r => setTimeout(r, 50));
  });

  it('Polish text without -v gets the installed pl_PL voice', async () => {
    muted = false;
    await run(['Serwer jest gotowy, wdrożenie zakończone.']);
    expect(spoken()).toBe('-v Zosia Serwer jest gotowy, wdrożenie zakończone.\n');
    for (let i = 0; i < 40 && posts.length < 1; i++) await new Promise(r => setTimeout(r, 50));
    await new Promise(r => setTimeout(r, 150));
  });

  it('English text, or an explicit -v, keeps its voice', async () => {
    muted = false;
    await run(['Deploy finished.']);
    await run(['-v', 'Daniel', 'Wdrożenie gotowe']);
    expect(spoken()).toBe('Deploy finished.\n-v Daniel Wdrożenie gotowe\n');
    for (let i = 0; i < 40 && posts.length < 1; i++) await new Promise(r => setTimeout(r, 50));
    await new Promise(r => setTimeout(r, 150));
  });

  it('muted: no sound, prints the text, posts it to the session', async () => {
    muted = true;
    const r = await run(['-v', 'Samantha', '-r', '200', 'Urgent action needed.', 'Pods down']);
    expect(r.status).toBe(0);
    expect(spoken()).toBe('');
    expect(r.stdout).toBe('🔇 say (muted): Urgent action needed. Pods down\n');
    expect(posts).toEqual([{ ptyId: 'pty-1', text: 'Urgent action needed. Pods down', heard: false }]);
  });

  it('muted: embedded speech commands are not shown', async () => {
    muted = true;
    const r = await run(['[[volm 1.0]] Loud [[slnc 200]]and clear']);
    expect(r.stdout).toBe('🔇 say (muted): Loud and clear\n');
  });

  it('muted: text from stdin', async () => {
    muted = true;
    const r = await run([], { input: 'from a pipe\n' });
    expect(r.stdout).toBe('🔇 say (muted): from a pipe\n');
  });

  it('muted: -o renders to a file through the real say', async () => {
    muted = true;
    await run(['-o', '/tmp/x.aiff', 'hello']);
    expect(spoken()).toBe('-o /tmp/x.aiff hello\n');
  });

  it('muted mid-sentence: the killed say\'s text goes to the conversation', async () => {
    muted = false;
    const done = run(['A long', 'sentence'], { slow: true });
    for (let i = 0; i < 50 && !spoken(); i++) await new Promise(r => setTimeout(r, 50));
    expect(spoken()).toBe('A long sentence\n');
    muted = true;
    // What the server does on mute: kill the real say (here: the stub's sleep).
    spawn('pkill', ['-f', 'sleep 29.7']);
    const r = await done;
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('🔇 say (muted): A long sentence\n');
    expect(posts).toEqual([{ ptyId: 'pty-1', text: 'A long sentence', heard: false }]);
  });

  it('killed while not muted: no post, the kill status passes through', async () => {
    muted = false;
    const done = run(['bye'], { slow: true });
    for (let i = 0; i < 50 && !spoken(); i++) await new Promise(r => setTimeout(r, 50));
    spawn('pkill', ['-f', 'sleep 29.7']);
    expect((await done).status).toBe(143);
    expect(posts).toEqual([]);
  });

  it('Overlord unreachable: falls through to the real say', async () => {
    expect((await run(['hello'], { host: 'http://127.0.0.1:1' })).status).toBe(0);
    expect(spoken()).toBe('hello\n');
  });
});

describe('mergeByTime', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
  it('inserts by time and keeps items without a timestamp in place', () => {
    const feed = [{ id: 'a', timestamp: at(1) }, { id: 'b' }, { id: 'c', timestamp: at(5) }];
    const out = mergeByTime(feed, [{ id: 's1', timestamp: at(3) }, { id: 's2', timestamp: at(9) }]);
    expect(out.map(i => i.id)).toEqual(['a', 'b', 's1', 'c', 's2']);
  });
});
