import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { isWindows, spawnScript } from './helpers/platform.js';

const BIN = path.resolve(__dirname, '../../../../bin');

// The Windows voice behind bin/say, without sound (SAY_SILENT=1). The voices differ
// per machine, so the tests read the list first.
describe.runIf(isWindows)('bin/say on Windows', { timeout: 30_000 }, () => {
  let server: http.Server;
  let base = '';
  let dir = '';
  /** Mute as of the n-th question (1 = before speaking). */
  let mutedFrom = Infinity;
  let asked = 0;
  let posts: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/api/speech/agent-muted') { asked++; res.end(JSON.stringify({ muted: asked >= mutedFrom })); return; }
      if (req.method !== 'POST') { res.statusCode = 404; res.end('{}'); return; }
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => { posts.push(JSON.parse(body)); res.end('{"ok":true}'); });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'say-win-'));
  });
  afterAll(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  beforeEach(() => { mutedFrom = Infinity; asked = 0; posts = []; });

  const run = (args: string[], opts: { input?: string; env?: Record<string, string> } = {}) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>(resolve => {
      const p = spawnScript(path.join(BIN, 'say'), args, {
        OVERLORD_HOST: base, OVERLORD_PTY_ID: 'pty-1', SAY_SILENT: '1', ...opts.env,
      });
      let stdout = '', stderr = '';
      p.stdout.on('data', c => { stdout += c; });
      p.stderr.on('data', c => { stderr += c; });
      p.on('close', status => resolve({ status, stdout, stderr }));
      p.stdin.end(opts.input ?? '');
    });
  const posted = async () => {
    for (let i = 0; i < 100 && posts.length === 0; i++) await new Promise(r => setTimeout(r, 50));
    return posts;
  };

  it('speaks with no setup and reports the text, Polish letters intact', async () => {
    const r = await run(['[[volm 0.5]] Zażółć "gęślą" jaźń']);
    expect(r).toEqual({ status: 0, stdout: '', stderr: '' });
    expect(await posted()).toEqual([{ ptyId: 'pty-1', text: 'Zażółć "gęślą" jaźń', heard: true }]);
  });

  it('lists voices in the format of the macOS say', async () => {
    const r = await run(['-v', '?']);
    expect(r.status).toBe(0);
    for (const line of r.stdout.trimEnd().split('\n')) expect(line).toMatch(/^.*[^ ] +[a-z]{2,3}_[A-Z]{2} +#.*$/);
  });

  it('-o writes a WAV, slower at a lower -r; a macOS voice name is no error', async () => {
    const wav = async (name: string, ...args: string[]) => {
      const file = path.join(dir, name);
      const r = await run(['-v', 'Samantha', ...args, '-o', file, 'The deploy has finished.']);
      expect(r).toEqual({ status: 0, stdout: '', stderr: '' });
      const buf = fs.readFileSync(file);
      expect(buf.subarray(0, 4).toString()).toBe('RIFF');
      return buf.length;
    };
    const normal = await wav('normal.wav');
    expect(normal).toBeGreaterThan(10_000);
    expect(await wav('slow.wav', '-r', '90')).toBeGreaterThan(normal * 1.2);
  });

  it('muted before speaking: prints and posts the text', async () => {
    mutedFrom = 1;
    const r = await run([], { input: 'Gotowe z rury\n' });
    expect(r.stdout).toBe('🔇 say (muted): Gotowe z rury\n');
    expect(posts).toEqual([{ ptyId: 'pty-1', text: 'Gotowe z rury', heard: false }]);
  });

  // By name, as in real use: Windows tries IPv6 first for "localhost", which takes 2 s.
  it('muted mid-sentence: stops and posts the text as muted', async () => {
    mutedFrom = 2;
    const text = 'This is a long sentence. '.repeat(900).trim();
    const r = await run([], { input: text, env: { OVERLORD_HOST: base.replace('127.0.0.1', 'localhost') } });
    expect(r.status).toBe(0);
    expect(r.stdout.startsWith('🔇 say (muted): This is a long')).toBe(true);
    expect(asked).toBeGreaterThanOrEqual(2);
    expect(posts).toEqual([{ ptyId: 'pty-1', text, heard: false }]);
  });

  it('OVERLORD_REAL_SAY wins over the system voice', async () => {
    const own = path.join(dir, 'own-say');
    fs.writeFileSync(own, '#!/bin/sh\necho "own: $*"\n', { mode: 0o755 });
    expect((await run(['hello'], { env: { OVERLORD_REAL_SAY: own.replace(/\\/g, '/') } })).stdout).toBe('own: hello\n');
  });

  it('Overlord unreachable: still speaks', async () => {
    expect((await run(['hello'], { env: { OVERLORD_HOST: 'http://127.0.0.1:1' } })).status).toBe(0);
  });
});
