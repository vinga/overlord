import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import path from 'path';
import { spawn } from 'child_process';
import type { AddressInfo } from 'net';

const OVR = path.resolve(__dirname, '../../../../bin/ovr');

interface Seen { method?: string; url?: string; body: string }

function run(args: string[], input: string, env: Record<string, string>): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(OVR, args, { env: { PATH: process.env.PATH ?? '', ...env } });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, out: out.trim(), err: err.trim() }));
    child.stdin.end(input);
  });
}

describe('bin/ovr view', () => {
  let server: http.Server;
  let env: Record<string, string>;
  const seen: Seen[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, body });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(req.method === 'GET'
          ? { views: [{ surfaceId: 'decisions', component: 'Decisions', title: 'For you', attention: true }] }
          : { ok: true, count: 1 }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    env = { OVERLORD_HOST: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, OVERLORD_PTY_ID: 'pty-test' };
  });
  afterAll(() => { server.close(); });

  it('set sends the component, flags and data', async () => {
    seen.length = 0;
    const data = { items: [{ name: 'pr', state: 'paused' }] };
    const r = await run(['view', 'set', 'delivery', '--component', 'Stages', '--title', 'Delivery', '--attention'], JSON.stringify(data), env);
    expect(r).toEqual({ code: 0, out: 'view delivery: shown', err: '' });
    expect(seen).toHaveLength(1);
    expect([seen[0].method, seen[0].url]).toEqual(['PUT', '/api/views']);
    expect(JSON.parse(seen[0].body)).toEqual({ ptyId: 'pty-test', surfaceId: 'delivery', component: 'Stages', title: 'Delivery', attention: true, refresh: null, data });
  });

  it('set takes plain text for Markdown', async () => {
    seen.length = 0;
    const r = await run(['view', 'set', 'status', '--component', 'Markdown'], '# Status\n\n- ok\n', env);
    expect(r.code).toBe(0);
    expect(JSON.parse(seen[0].body)).toMatchObject({ surfaceId: 'status', component: 'Markdown', title: null, attention: false, data: '# Status\n\n- ok' });
  });

  it('set refuses bad JSON without calling the server', async () => {
    seen.length = 0;
    const r = await run(['view', 'set', 'x', '--component', 'Decisions'], 'not json', env);
    expect(r.code).toBe(1);
    expect(seen).toHaveLength(0);
  });

  it('ls and rm', async () => {
    seen.length = 0;
    const ls = await run(['view', 'ls'], '', env);
    expect(ls.out).toBe('decisions\tDecisions For you  (attention)');
    const rm = await run(['view', 'rm', 'decisions'], '', env);
    expect(rm.out).toBe('removed view decisions');
    expect(seen.map(s => `${s.method} ${s.url}`)).toEqual(['GET /api/views?ptyId=pty-test', 'DELETE /api/views/decisions?ptyId=pty-test']);
  });

  it('exits 2 when the server is down', async () => {
    const r = await run(['view', 'ls'], '', { ...env, OVERLORD_HOST: 'http://127.0.0.1:1' });
    expect(r.code).toBe(2);
  });
});
