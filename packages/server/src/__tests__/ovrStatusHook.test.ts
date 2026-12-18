import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'http';
import path from 'path';
import { spawn } from 'child_process';
import type { AddressInfo } from 'net';

const HOOK = path.resolve(__dirname, '../../../../bin/ovr-status-hook');

interface Seen { method?: string; url?: string; body: string }

function run(input: string, env: Record<string, string>): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(HOOK, [], { env: { PATH: process.env.PATH ?? '', ...env } });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(input);
  });
}

const payload = {
  ticket: 'X-1', title: 'Keep the order', url: 'https://jira.test/browse/X-1', state: '/tmp/sdlc.json',
  stages: [{ name: 'start', state: 'done' }, { name: 'pr', state: 'skipped' }, { name: 'resolve', state: 'paused' }, { name: 'ready for QA', state: 'open' }],
  agent: 'watching PR 8', steps: 'Steps: resolve 3 of 5 done',
  pending: [
    { id: 'approve', what: 'Ask a reviewer to approve PR 8', options: [], where: 'do it in GitHub' },
    { id: 'q-flaky', what: 'Fix the flaky tests?', context: 'They fail 1 in 5.', found: 'ci.log', pick: 'y — cheap, and it unblocks CI', multiple: false,
      options: [{ key: 'y', label: 'yes', result: 'after the merge' }, { key: 'n', label: 'no' }] },
  ],
};

describe('bin/ovr-status-hook', () => {
  let server: http.Server;
  let env: Record<string, string>;
  let refuse: string | null = null;
  const seen: Seen[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, body });
        res.setHeader('Content-Type', 'application/json');
        if (refuse && body.includes(`"surfaceId": "${refuse}"`)) { res.statusCode = 400; res.end('{"error":"refused"}'); return; }
        res.end(JSON.stringify({ ok: true, count: 2 }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    env = { OVERLORD_HOST: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, OVERLORD_PTY_ID: 'pty-test' };
  });
  afterAll(() => { server.close(); });
  beforeEach(() => { seen.length = 0; refuse = null; });

  const put = (id: string) => JSON.parse(seen.find(s => s.method === 'PUT' && s.body.includes(`"surfaceId": "${id}"`))!.body);

  it('shows the stages and the pending items, then prints one line to stand in for the block', async () => {
    const r = await run(JSON.stringify(payload), env);
    expect(r).toEqual({ code: 0, out: '[X-1](https://jira.test/browse/X-1) · resolve ⏸️ · 👉 You: 2 waiting, see Views\n', err: '' });
    expect(seen.map(s => `${s.method} ${s.url}`).sort()).toEqual(['PUT /api/views', 'PUT /api/views']);
    expect(put('delivery')).toEqual({
      ptyId: 'pty-test', surfaceId: 'delivery', component: 'Stages', title: 'Delivery', attention: false, refresh: 'Show the hy-deliver status again',
      data: { items: payload.stages, note: 'Agent: watching PR 8 · Steps: resolve 3 of 5 done', link: { label: 'X-1 — Keep the order', url: 'https://jira.test/browse/X-1' } },
    });
    expect(put('for-you')).toEqual({
      ptyId: 'pty-test', surfaceId: 'for-you', component: 'Decisions', title: 'For you', attention: true, refresh: null,
      data: { items: [
        { id: 'approve', question: 'Ask a reviewer to approve PR 8', options: [], where: 'do it in GitHub' },
        { id: 'q-flaky', question: 'Fix the flaky tests?', options: payload.pending[1].options, context: 'They fail 1 in 5.', found: 'ci.log', pick: 'y', pickWhy: 'cheap, and it unblocks CI' },
      ] },
    });
  });

  it('removes the pending view when nothing waits, and says so', async () => {
    const r = await run(JSON.stringify({ ...payload, pending: [], stages: payload.stages.map(s => ({ ...s, state: 'done' })) }), env);
    expect(r.out).toBe('[X-1](https://jira.test/browse/X-1) · done ✅ · ✔ You: nothing to do\n');
    expect(seen.map(s => `${s.method} ${s.url}`).sort()).toEqual(['DELETE /api/views/for-you?ptyId=pty-test', 'PUT /api/views']);
  });

  it('pick: several keys only for a multiple choice; a pick naming no option is dropped', async () => {
    const options = [{ key: 'a', label: 'retry' }, { key: 'b', label: 'cache' }, { key: 'c', label: 'timeout' }];
    await run(JSON.stringify({ ...payload, pending: [
      { id: 'm', what: 'Which?', multiple: true, pick: 'a, c — the cheap ones', options },
      { id: 's', what: 'Which one?', pick: 'a, c', options },
      { id: 'n', what: 'Which one?', pick: 'none yet', options },
    ] }), env);
    const items = put('for-you').data.items;
    expect(items[0]).toMatchObject({ pick: 'a,c', pickWhy: 'the cheap ones', multiple: true });
    expect(items[1].pick).toBeUndefined();
    expect(items[2].pick).toBeUndefined();
  });

  it('carries the QA line in the note', async () => {
    await run(JSON.stringify({ ...payload, steps: undefined, qa: 'ready, hints in the ticket' }), env);
    expect(put('delivery').data.note).toBe('Agent: watching PR 8 · QA: ready, hints in the ticket');
  });

  it('OVR_STATUS_REFRESH empty: no refresh prompt', async () => {
    await run(JSON.stringify(payload), { ...env, OVR_STATUS_REFRESH: '' });
    expect(put('delivery').refresh).toBeNull();
  });

  it('prints nothing when a view is refused, so the caller prints its own block', async () => {
    for (const id of ['for-you', 'delivery']) {
      refuse = id;
      expect(await run(JSON.stringify(payload), env)).toEqual({ code: 0, out: '', err: '' });
    }
  });

  it('prints nothing and exits 0 with the server down, bad input or no stages', async () => {
    expect(await run(JSON.stringify(payload), { ...env, OVERLORD_HOST: 'http://127.0.0.1:1' })).toEqual({ code: 0, out: '', err: '' });
    expect(await run('not json', env)).toEqual({ code: 0, out: '', err: '' });
    expect(await run(JSON.stringify({ ...payload, stages: [] }), env)).toEqual({ code: 0, out: '', err: '' });
    expect(seen.filter(s => s.method === 'PUT')).toHaveLength(0);
  });
});
