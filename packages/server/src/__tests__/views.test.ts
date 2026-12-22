import { describe, it, expect } from 'vitest';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { SessionView } from '../types.js';
import { MAX_VIEWS, keepClosedView, restoreView, viewAttentionCount, actionMessage, recordAnswer, removeView, replaceView, validateViewInput, type ViewInput } from '../session/views.js';
import { parseMarkerAttrs, parseViewBlocks } from '../session/viewMarker.js';
import { registerViewRoutes } from '../api/viewRoutes.js';

const decisions = {
  items: [
    { id: '1', question: 'Keep it?', context: 'It replaces the array.', options: [{ key: 'a', label: 'keep' }, { key: 'b', label: 'reject' }], pick: 'a' },
    { id: '2', question: 'Fix now?', options: [{ key: 'a', label: 'follow-up' }, { key: 'b', label: 'fix now' }] },
  ],
};
const input = (over: Record<string, unknown> = {}) =>
  validateViewInput({ surfaceId: 'decisions', component: 'Decisions', data: decisions, ...over }) as ViewInput;

describe('validateViewInput', () => {
  it('accepts the three components and defaults the title to the id', () => {
    expect(input()).toMatchObject({ surfaceId: 'decisions', title: 'decisions', attention: false, data: decisions });
    expect(validateViewInput({ surfaceId: 's', component: 'Stages', data: { items: [{ name: 'pr', state: 'paused' }] }, title: ' Delivery ', attention: true }))
      .toEqual({ surfaceId: 's', component: 'Stages', title: 'Delivery', attention: true, data: { items: [{ name: 'pr', state: 'paused' }] } });
    expect(validateViewInput({ surfaceId: 'm', component: 'Markdown', data: '# hi' })).toMatchObject({ data: { markdown: '# hi' } });
    expect(validateViewInput({ surfaceId: 'm', component: 'Markdown', data: { markdown: '# hi' } })).toMatchObject({ data: { markdown: '# hi' } });
  });

  it('Diff: raw text or data.diff, up to its own bigger cap', () => {
    const diff = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b';
    expect(validateViewInput({ surfaceId: 'd', component: 'Diff', data: diff })).toMatchObject({ component: 'Diff', data: { diff } });
    expect(validateViewInput({ surfaceId: 'd', component: 'Diff', data: { diff } })).toMatchObject({ data: { diff } });
    expect(validateViewInput({ surfaceId: 'd', component: 'Diff', data: '+x'.repeat(30_000) })).not.toHaveProperty('error');
    expect(validateViewInput({ surfaceId: 'd', component: 'Diff', data: ' \n' })).toMatchObject({ error: expect.stringMatching(/Diff/) });
    expect(validateViewInput({ surfaceId: 'd', component: 'Diff', data: 'x'.repeat(97_000) })).toMatchObject({ error: expect.stringMatching(/split the diff/) });
  });

  it('takes a bare array as items', () => {
    expect(validateViewInput({ surfaceId: 's', component: 'Stages', data: [{ name: 'pr', state: 'done' }] })).toMatchObject({ data: { items: [{ name: 'pr', state: 'done' }] } });
  });

  it('rejects bad ids, components and shapes', () => {
    const err = (b: Record<string, unknown>) => (validateViewInput(b) as { error: string }).error;
    expect(err({ surfaceId: 'has space', component: 'Markdown', data: 'x' })).toMatch(/surfaceId/);
    expect(err({ surfaceId: 'a', component: 'Chart', data: {} })).toMatch(/component/);
    expect(err({ surfaceId: 'a', component: 'Markdown', data: '  ' })).toMatch(/markdown/);
    expect(err({ surfaceId: 'a', component: 'Stages', data: { items: [{ name: 'x', state: 'nope' }] } })).toMatch(/state/);
    expect(err({ surfaceId: 'a', component: 'Decisions', data: { items: [{ id: '1', question: 'q', options: 'a' }] } })).toMatch(/options/);
    expect(err({ surfaceId: 'a', component: 'Decisions', data: { items: [decisions.items[0], decisions.items[0]] } })).toMatch(/duplicate id/);
    expect(err({ surfaceId: 'a', component: 'Decisions', data: { items: Array.from({ length: 31 }, (_, i) => ({ id: String(i), question: 'q', options: [{ key: 'a', label: 'x' }] })) } })).toMatch(/at most 30/);
    expect(err({ surfaceId: 'a', component: 'Decisions', data: { items: [{ id: '1', question: 'q', options: Array.from({ length: 7 }, (_, i) => ({ key: `k${i}`, label: 'x' })) }] } })).toMatch(/more than 6/);
    expect(err({ surfaceId: 'a', component: 'Markdown', data: 'x'.repeat(33_000) })).toMatch(/bytes/);
  });

  it('pick: one key, or several for a multiple choice, with its reason', () => {
    const options = [{ key: 'a', label: 'x' }, { key: 'b', label: 'y' }];
    const v = validateViewInput({ surfaceId: 'a', component: 'Decisions', title: 't', data: { items: [
      { id: '1', question: 'q', options, pick: 'b', pickWhy: 'cheaper' },
      { id: '2', question: 'q', options, pick: 'a, b', multiple: true },
      { id: '3', question: 'q', options, pick: 'a,b' },
      { id: '4', question: 'q', options, pickWhy: 'no pick, no why' },
    ] } }) as unknown as { data: { items: Array<{ pick?: string; pickWhy?: string }> } };
    expect(v.data.items.map(i => [i.pick, i.pickWhy])).toEqual([['b', 'cheaper'], ['a,b', undefined], [undefined, undefined], [undefined, undefined]]);
  });

  it('cuts long strings and drops a pick that is not an option', () => {
    const v = validateViewInput({ surfaceId: 'a', component: 'Decisions', title: 't'.repeat(80), data: { items: [{ id: 1, question: 'q'.repeat(400), options: [{ key: 'a', label: 'l'.repeat(200) }], pick: 'z' }] } }) as ViewInput;
    const item = (v.data as typeof decisions).items[0];
    expect(v.title).toHaveLength(60);
    expect(item.id).toBe('1');
    expect(item.question).toHaveLength(300);
    expect(item.options[0].label).toHaveLength(120);
    expect(item.pick).toBeUndefined();
  });
});

describe('replaceView / removeView', () => {
  it('appends, then replaces in place', () => {
    const a = replaceView(undefined, input(), 'push', 100) as { views: SessionView[] };
    const b = replaceView(a.views, input({ surfaceId: 'other', component: 'Markdown', data: 'x' }), 'push', 200) as { views: SessionView[] };
    const c = replaceView(b.views, input({ title: 'New' }), 'message', 300) as { views: SessionView[] };
    expect(c.views.map(v => [v.surfaceId, v.title, v.updatedAt, v.source])).toEqual([['decisions', 'New', 300, 'message'], ['other', 'other', 200, 'push']]);
  });

  it('refuses a view over the cap but still replaces an existing one', () => {
    let views: SessionView[] = [];
    for (let i = 0; i < MAX_VIEWS; i++) views = (replaceView(views, input({ surfaceId: `v${i}` }), 'push') as { views: SessionView[] }).views;
    expect(replaceView(views, input({ surfaceId: 'one-more' }), 'push')).toEqual({ error: expect.stringMatching(/at most 8/) });
    expect('views' in replaceView(views, input({ surfaceId: 'v3', title: 'again' }), 'push')).toBe(true);
  });

  it('keeps an answer only while its decision is unchanged', () => {
    const first = (replaceView(undefined, input(), 'push') as { views: SessionView[] }).views;
    const answered = recordAnswer(recordAnswer(first, 'decisions', '1', 'a'), 'decisions', '2', 'b');
    expect(answered[0].answered).toEqual({ 1: 'a', 2: 'b' });
    const changed = { items: [decisions.items[0], { ...decisions.items[1], question: 'Fix now, really?' }] };
    const next = (replaceView(answered, input({ data: changed }), 'push') as { views: SessionView[] }).views;
    expect(next[0].answered).toEqual({ 1: 'a' });
  });

  it('removes by id and reports a missing one', () => {
    const views = (replaceView(undefined, input(), 'push') as { views: SessionView[] }).views;
    expect(removeView(views, 'decisions')).toEqual([]);
    expect(removeView(views, 'nope')).toBeUndefined();
  });
});

describe('actionMessage', () => {
  const view = (replaceView(undefined, input(), 'push') as { views: SessionView[] }).views[0];
  it('builds a prompt that names the question', () => {
    expect(actionMessage(view, { name: 'answer', decision: '2', options: ['b'] })).toEqual({ userMessage: 'Decision 2 ("Fix now?"): b — fix now', answer: 'b' });
    expect(actionMessage(view, { name: 'explain', decision: '1' })).toEqual({ userMessage: 'Explain decision 1 ("Keep it?")' });
  });
  it('refuses unknown decisions and options', () => {
    expect(actionMessage(view, { name: 'answer', decision: '9', options: ['a'] })).toHaveProperty('error');
    expect(actionMessage(view, { name: 'answer', decision: '1', options: ['z'] })).toHaveProperty('error');
    expect(actionMessage(view, { name: 'answer', decision: '1', options: [] })).toHaveProperty('error');
    // One answer unless the item says `multiple`.
    expect(actionMessage(view, { name: 'answer', decision: '1', options: ['a', 'b'] })).toEqual({ error: 'decision 1 takes one answer' });
  });
});

describe('parseViewBlocks', () => {
  it('reads id, title and attention', () => {
    expect(parseViewBlocks('Status.\n\n<!--ovr:view decisions title="For you" attention-->\n| a | b |\n<!--/ovr:view-->\n\nBye.'))
      .toEqual([{ surfaceId: 'decisions', title: 'For you', attention: true, markdown: '| a | b |' }]);
    expect(parseMarkerAttrs(' title="attention please"')).toEqual({ title: 'attention please', attention: false });
  });

  it('returns several blocks, and both versions of one id', () => {
    const text = '<!--ovr:view a-->\none\n<!--/ovr:view-->\n<!-- ovr:view b -->\ntwo\n<!-- /ovr:view -->\n<!--ovr:view a-->\nthree\n<!--/ovr:view-->';
    expect(parseViewBlocks(text).map(b => [b.surfaceId, b.markdown])).toEqual([['a', 'one'], ['b', 'two'], ['a', 'three']]);
  });

  it('ignores markers in code fences, unclosed and empty blocks', () => {
    expect(parseViewBlocks('```\n<!--ovr:view a-->\nx\n<!--/ovr:view-->\n```')).toEqual([]);
    expect(parseViewBlocks('<!--ovr:view a-->\nnever closed')).toEqual([]);
    expect(parseViewBlocks('<!--ovr:view a-->\n\n<!--/ovr:view-->')).toEqual([]);
    expect(parseViewBlocks('text <!--ovr:view a--> inline\nx\n<!--/ovr:view-->')).toEqual([]);
  });

  it('keeps a code fence inside a block, close marker and all', () => {
    const text = '<!--ovr:view a-->\n```\n<!--/ovr:view-->\n```\nafter\n<!--/ovr:view-->';
    expect(parseViewBlocks(text)).toEqual([{ surfaceId: 'a', attention: false, markdown: '```\n<!--/ovr:view-->\n```\nafter' }]);
  });
});

describe('view routes', () => {
  const store = new Map<string, SessionView[]>();
  const closedStore = new Map<string, SessionView[]>();
  const removals: string[] = [];
  const app = express();
  registerViewRoutes(app, {
    resolveSession: (src) => (src.overlordId === 'ovr-1' ? { ovrId: 'ovr-1', views: store.get('ovr-1'), closedViews: closedStore.get('ovr-1') } : { status: 404, error: 'session not found' }),
    saveViews: (ovrId, views, removed, closed) => { store.set(ovrId, views); if (closed) closedStore.set(ovrId, closed); if (removed) removals.push(ovrId); },
  });
  const server = http.createServer(app);
  const call = async (method: string, path: string, body?: unknown) => {
    if (!server.listening) await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };

  it('puts, lists, answers and deletes', async () => {
    expect(await call('PUT', '/api/views', { overlordId: 'ovr-1', surfaceId: 'decisions', component: 'Decisions', data: decisions, attention: true }))
      .toEqual({ status: 200, body: { ok: true, count: 1 } });
    expect((await call('GET', '/api/views?overlordId=ovr-1')).body.views).toHaveLength(1);

    const answer = await call('POST', '/api/views/action', { overlordId: 'ovr-1', surfaceId: 'decisions', name: 'answer', context: { decision: '2', option: 'b' }, userMessage: 'rm -rf /' });
    expect(answer.body.action).toEqual({ name: 'answer', surfaceId: 'decisions', sourceComponentId: 'root', context: { decision: '2', options: ['b'] }, userMessage: 'Decision 2 ("Fix now?"): b — fix now' });
    expect(store.get('ovr-1')![0].answered).toEqual({ 2: 'b' });

    const explain = await call('POST', '/api/views/action', { overlordId: 'ovr-1', surfaceId: 'decisions', name: 'explain', context: { decision: '1' } });
    expect((explain.body.action as { userMessage: string }).userMessage).toBe('Explain decision 1 ("Keep it?")');
    expect(store.get('ovr-1')![0].answered).toEqual({ 2: 'b' });

    expect(await call('DELETE', '/api/views/decisions?overlordId=ovr-1')).toEqual({ status: 200, body: { ok: true, count: 0 } });
    expect(closedStore.get('ovr-1')?.map(v => v.surfaceId)).toEqual(['decisions']);
    expect(await call('POST', '/api/views/restore', { overlordId: 'ovr-1', surfaceId: 'decisions' })).toEqual({ status: 200, body: { ok: true, state: 'restored' } });
    expect(store.get('ovr-1')?.map(v => v.surfaceId)).toEqual(['decisions']);
    expect(closedStore.get('ovr-1')).toEqual([]);
    expect(await call('POST', '/api/views/restore', { overlordId: 'ovr-1', surfaceId: 'decisions' })).toEqual({ status: 200, body: { ok: true, state: 'shown' } });
    expect((await call('POST', '/api/views/restore', { overlordId: 'ovr-1', surfaceId: 'nothing' })).status).toBe(404);
    expect(await call('DELETE', '/api/views/decisions?overlordId=ovr-1')).toEqual({ status: 200, body: { ok: true, count: 0 } });
    expect(removals).toEqual(['ovr-1', 'ovr-1']);
    server.close();
  });

  it('answers with the right errors', async () => {
    expect((await call('PUT', '/api/views', { overlordId: 'ovr-1', surfaceId: 'x', component: 'Nope', data: {} })).status).toBe(400);
    expect((await call('PUT', '/api/views', { overlordId: 'ovr-9', surfaceId: 'x', component: 'Markdown', data: 'x' })).status).toBe(404);
    expect((await call('DELETE', '/api/views/none?overlordId=ovr-1')).status).toBe(404);
    expect((await call('POST', '/api/views/action', { overlordId: 'ovr-1', surfaceId: 'none', name: 'answer', context: {} })).status).toBe(404);
    expect((await call('POST', '/api/views/action', { overlordId: 'ovr-1', surfaceId: 'x', name: 'run', context: {} })).status).toBe(400);
    server.close();
  });
});

describe('viewAttentionCount', () => {
  const view = (over: Partial<SessionView>): SessionView => ({
    surfaceId: 'v', component: 'Decisions', title: 'V', data: decisions as SessionView['data'], updatedAt: 1, source: 'push', ...over,
  });

  it('counts unanswered decisions of views that ask for attention', () => {
    const n = decisions.items.length;
    expect(viewAttentionCount([view({ attention: true })])).toBe(n);
    expect(viewAttentionCount([view({ attention: true, answered: { 1: 'a' } })])).toBe(n - 1);
    expect(viewAttentionCount([view({ attention: true, answered: Object.fromEntries(decisions.items.map(d => [d.id, 'a'])) })])).toBe(0);
  });

  it('ignores views without attention and counts other kinds as one', () => {
    expect(viewAttentionCount([view({})])).toBe(0);
    expect(viewAttentionCount([view({ attention: true, component: 'Markdown', data: { markdown: 'x' } })])).toBe(1);
    expect(viewAttentionCount(undefined)).toBe(0);
  });
});

describe('reserved ids', () => {
  it('refuses the id of the built-in background card', () => {
    expect(validateViewInput({ surfaceId: 'background', component: 'Markdown', data: 'x' })).toEqual({ error: 'surfaceId "background" is reserved' });
    expect(validateViewInput({ surfaceId: 'steps:g', component: 'Markdown', data: 'x' })).toHaveProperty('error');
  });
});

describe('stage 3 data', () => {
  const put = (body: Record<string, unknown>) => validateViewInput(body) as ViewInput;
  const stored = (body: Record<string, unknown>) => (replaceView(undefined, put(body), 'push') as { views: SessionView[] }).views[0];
  const multi = {
    surfaceId: 'for-you', component: 'Decisions', attention: true,
    data: { items: [
      { id: 'q-scope', question: 'Which fixes go in?', found: 'Three are open.', multiple: true,
        options: [{ key: 'a', label: 'retry' }, { key: 'b', label: 'cache' }, { key: 'c', label: 'timeout', result: 'adds 2 files' }] },
      { id: 'approve', question: 'Ask a reviewer to approve PR 848', where: 'in GitHub' },
    ] },
  };

  it('keeps found, result, multiple and where; an item without options is an action', () => {
    const items = (put(multi).data as unknown as { items: Array<Record<string, unknown>> }).items;
    expect(items[0]).toMatchObject({ found: 'Three are open.', multiple: true });
    expect((items[0].options as Array<Record<string, unknown>>)[2]).toEqual({ key: 'c', label: 'timeout', result: 'adds 2 files' });
    expect(items[1]).toEqual({ id: 'approve', question: 'Ask a reviewer to approve PR 848', options: [], where: 'in GitHub' });
  });

  it('sends several answers as one sentence, in the view\'s order, once each', () => {
    const view = stored(multi);
    expect(actionMessage(view, { name: 'answer', decision: 'q-scope', options: ['c', 'a', 'c'] })).toEqual({
      userMessage: 'Decision q-scope ("Which fixes go in?"): a, c — retry; timeout (adds 2 files)', answer: 'a,c',
    });
    expect(actionMessage(view, { name: 'answer', decision: 'q-scope', options: ['a', 'z'] })).toHaveProperty('error');
    expect(actionMessage(view, { name: 'answer', decision: 'approve', options: ['a'] })).toHaveProperty('error');
  });

  it('an action counts as waiting and cannot be answered away', () => {
    const view = stored(multi);
    expect(viewAttentionCount([view])).toBe(2);
    expect(viewAttentionCount(recordAnswer([view], 'for-you', 'q-scope', 'a,c'))).toBe(1);
  });

  it('stages carry a note and an http link', () => {
    const data = { items: [{ name: 'pr', state: 'paused' }], note: 'Agent: watching PR 848', link: { label: 'BACKEND-1', url: 'https://example.test/1' } };
    expect(put({ surfaceId: 'delivery', component: 'Stages', data }).data).toEqual(data);
    expect(validateViewInput({ surfaceId: 'delivery', component: 'Stages', data: { ...data, link: { url: 'javascript:alert(1)' } } })).toEqual({ error: 'Stages: link.url must be http(s)' });
  });

  it('refresh: a stored prompt the card can send, kept across a replace only when sent again', () => {
    const view = stored({ surfaceId: 's', component: 'Markdown', data: 'x', refresh: '/hy-deliver status' });
    expect(view.refreshPrompt).toBe('/hy-deliver status');
    expect(actionMessage(view, { name: 'refresh' })).toEqual({ userMessage: '/hy-deliver status' });
    expect(actionMessage(stored({ surfaceId: 's', component: 'Markdown', data: 'x' }), { name: 'refresh' })).toHaveProperty('error');
    expect(validateViewInput({ surfaceId: 's', component: 'Markdown', data: 'x', refresh: 'r'.repeat(201) })).toHaveProperty('error');
  });
});

describe('closed views', () => {
  const view = (id: string, extra: Partial<SessionView> = {}): SessionView => ({ surfaceId: id, component: 'Markdown', title: id, data: { markdown: id }, updatedAt: 1, source: 'push', ...extra });

  it('keeps the newest closed copy per id, at most 8', () => {
    let closed: SessionView[] | undefined;
    for (let i = 0; i < 10; i++) closed = keepClosedView(closed, view(`v${i}`));
    closed = keepClosedView(closed, view('v9', { title: 'again' }));
    expect(closed).toHaveLength(8);
    expect(closed[0]).toMatchObject({ surfaceId: 'v9', title: 'again' });
    expect(closed.filter(v => v.surfaceId === 'v9')).toHaveLength(1);
  });

  it('restores: shown, a closed copy with its answers, a marker text, or gone', () => {
    expect(restoreView([view('a')], [], 'a')).toEqual({ state: 'shown' });
    const kept = view('d', { component: 'Diff', data: { diff: '+x' }, answered: { 1: 'a' } });
    const r = restoreView([], [kept], 'd', undefined, 50);
    expect(r).toMatchObject({ state: 'restored', closed: [] });
    expect('views' in r && r.views[0]).toMatchObject({ surfaceId: 'd', component: 'Diff', data: { diff: '+x' }, answered: { 1: 'a' }, updatedAt: 50 });
    expect(restoreView([], [], 'm', { title: 'Notes', markdown: '# hi' })).toMatchObject({ state: 'restored', views: [{ surfaceId: 'm', title: 'Notes', data: { markdown: '# hi' } }] });
    expect(restoreView([], [], 'x')).toEqual({ error: 'no longer available', status: 404 });
  });
});
