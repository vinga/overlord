import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import path from 'path';
import { spawn } from 'child_process';
import type { AddressInfo } from 'net';

const HOOK = path.resolve(__dirname, '../../../../bin/ovr-steps-hook');

interface Seen { method?: string; url?: string; body: string }

function run(input: string, env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(HOOK, [], { env: { PATH: process.env.PATH ?? '', ...env } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.end(input);
  });
}

describe('bin/ovr-steps-hook', () => {
  let server: http.Server;
  let host = '';
  const seen: Seen[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, body });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, count: 2 }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => { server.close(); });

  it('sends { phase, steps } as the hy-deliver group, silently', async () => {
    seen.length = 0;
    const payload = {
      phase: 'pr',
      ticket: 'X-1',
      steps: [
        { id: '1', title: 'Open the PR', status: 'done' },
        { id: '2', title: 'QA hints', status: 'skipped', note: 'no QA' },
      ],
    };
    const r = await run(JSON.stringify(payload), { OVERLORD_HOST: host, OVERLORD_PTY_ID: 'pty-test' });
    expect(r).toEqual({ code: 0, out: '' });
    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe('PUT');
    expect(seen[0].url).toBe('/api/todos/group');
    expect(JSON.parse(seen[0].body)).toEqual({
      ptyId: 'pty-test',
      group: 'hy-deliver',
      title: 'pr',
      items: payload.steps,
    });
  });

  it('exits 0 and prints nothing on bad input', async () => {
    seen.length = 0;
    const r = await run('not json', { OVERLORD_HOST: host, OVERLORD_PTY_ID: 'pty-test' });
    expect(r).toEqual({ code: 0, out: '' });
    expect(seen).toHaveLength(0);
  });

  it('exits 0 and prints nothing when the server is down', async () => {
    const r = await run('{"phase":"pr","steps":[]}', { OVERLORD_HOST: 'http://127.0.0.1:1', OVERLORD_PTY_ID: 'pty-test' });
    expect(r).toEqual({ code: 0, out: '' });
  });
});
