import express from 'express';
import type { Server } from 'http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateTodoGroupInput, replaceTodoGroup, groupOfPin, upsertPin, validatePinInput, frontPin, MAX_GROUP_ITEMS, MAX_TODO_GROUPS, MAX_TODOS, MAX_PINS, type TodoGroupInput } from '../session/pins.js';
import { registerTodoGroupRoutes } from '../api/todoGroupRoutes.js';
import type { Pin } from '../types.js';

const item = (id: string, status = 'open', extra: Record<string, unknown> = {}) => ({ id, title: `Step ${id}`, status, ...extra });
const valid = (group: string, items: unknown[], title?: string): TodoGroupInput => {
  const v = validateTodoGroupInput({ group, title, items });
  if ('error' in v) throw new Error(v.error);
  return v;
};
const replace = (list: Pin[] | undefined, input: TodoGroupInput, now = 100): Pin[] => {
  const r = replaceTodoGroup(list, input, now);
  if ('error' in r) throw new Error(r.error);
  return r.pins;
};
const manual = (text: string): Pin => ({ id: `pin-${text}`, url: '', title: text, kind: 'todo', text, createdAt: 1 });

describe('validateTodoGroupInput', () => {
  it('normalizes a list; the title defaults to the group key', () => {
    expect(valid('hy-deliver', [item('2b', 'skipped', { note: ' not\n needed ' }), { id: 3, title: ' Plan ', status: 'done' }])).toEqual({
      group: 'hy-deliver', title: 'hy-deliver',
      items: [{ id: '2b', title: 'Step 2b', status: 'skipped', note: 'not needed' }, { id: '3', title: 'Plan', status: 'done' }],
    });
  });
  it('rejects a bad group, status, id, duplicate id and too many items', () => {
    expect(validateTodoGroupInput({ group: 'a b', items: [] })).toHaveProperty('error');
    expect(validateTodoGroupInput({ group: 'g', items: 'x' })).toHaveProperty('error');
    expect(validateTodoGroupInput({ group: 'g', items: [item('1', 'nope')] })).toHaveProperty('error');
    expect(validateTodoGroupInput({ group: 'g', items: [item('a/b')] })).toHaveProperty('error');
    expect(validateTodoGroupInput({ group: 'g', items: [item('1'), item('1')] })).toHaveProperty('error');
    expect(validateTodoGroupInput({ group: 'g', items: [{ id: '1', status: 'open' }] })).toHaveProperty('error');
    expect(validateTodoGroupInput({ group: 'g', items: Array.from({ length: MAX_GROUP_ITEMS + 1 }, (_, i) => item(String(i))) })).toHaveProperty('error');
  });
  it('cuts an over-long title and note instead of refusing', () => {
    const v = valid('g', [{ id: '1', title: 't'.repeat(500), status: 'open', note: 'n'.repeat(500) }], 'x'.repeat(100));
    expect(v.title).toHaveLength(60);
    expect(v.items[0].title).toHaveLength(200);
    expect(v.items[0].note).toHaveLength(300);
  });
});

describe('replaceTodoGroup', () => {
  it('writes steps as agent TODOs in the sent order, with stable ids', () => {
    const pins = replace([manual('mine')], valid('hy-deliver', [item('1', 'done'), item('2b', 'skipped', { note: 'n/a' }), item('3')], 'start'));
    expect(pins.map(p => p.id)).toEqual(['pin-mine', 'grp-hy-deliver-1', 'grp-hy-deliver-2b', 'grp-hy-deliver-3']);
    expect(pins[1]).toMatchObject({ kind: 'todo', owner: 'agent', text: '1 Step 1', group: 'hy-deliver', groupTitle: 'start', done: true, doneBy: 'agent', doneAt: 100 });
    expect(pins[2]).toMatchObject({ skipped: true, note: 'n/a' });
    expect(pins[2].done).toBeUndefined();
    expect(pins[3].done).toBeUndefined();
    expect(pins[3].skipped).toBeUndefined();
  });
  it('replaces the group in place and keeps other pins, groups and timestamps', () => {
    let pins = replace([manual('a')], valid('g1', [item('1', 'done'), item('2')]), 100);
    pins = [...pins, manual('b')];
    pins = replace(pins, valid('g2', [item('x')]), 150);
    pins = replace(pins, valid('g1', [item('1', 'done'), item('2', 'done')], 'next phase'), 200);
    expect(pins.map(p => p.id)).toEqual(['pin-a', 'grp-g1-1', 'grp-g1-2', 'pin-b', 'grp-g2-x']);
    expect(pins[1]).toMatchObject({ doneAt: 100, createdAt: 100, groupTitle: 'next phase' });
    expect(pins[2]).toMatchObject({ doneAt: 200, createdAt: 100 });
  });
  it('an empty list removes the group only', () => {
    const pins = replace(replace([manual('a')], valid('g', [item('1')])), valid('g', []));
    expect(pins.map(p => p.id)).toEqual(['pin-a']);
  });
  it('caps the number of groups; replacing an existing one still works', () => {
    let pins: Pin[] = [];
    for (let i = 0; i < MAX_TODO_GROUPS; i++) pins = replace(pins, valid(`g${i}`, [item('1')]));
    expect(replaceTodoGroup(pins, valid('one-more', [item('1')]))).toHaveProperty('error');
    expect(replaceTodoGroup(pins, valid('g0', [item('1', 'done')]))).toHaveProperty('pins');
  });
  it('steps stay outside the manual TODO cap, the link cap and text dedupe', () => {
    let pins = replace([], valid('g', Array.from({ length: MAX_GROUP_ITEMS }, (_, i) => item(String(i)))));
    const todo = (text: string) => validatePinInput({ url: '', kind: 'todo', text }) as Exclude<ReturnType<typeof validatePinInput>, { error: string }>;
    for (let i = 0; i < MAX_TODOS; i++) {
      const r = upsertPin(pins, todo(`manual ${i}`));
      if ('error' in r) throw new Error(r.error);
      pins = r.pins;
    }
    expect(upsertPin(pins, todo('one too many'))).toHaveProperty('error');
    // Same text as a step: a new manual item, the step is untouched.
    const same = upsertPin(replace([], valid('g', [item('1')])), todo('1 Step 1'));
    expect('pins' in same && same.pins.map(p => p.group)).toEqual(['g', undefined]);
    // frontPin trims links only.
    let links: Pin[] = replace([], valid('g', [item('1')]));
    for (let i = 0; i <= MAX_PINS; i++) links = frontPin(links, { url: `https://a.b/${i}`, title: String(i), kind: 'link' });
    expect(links.filter(p => p.kind !== 'todo')).toHaveLength(MAX_PINS);
    expect(links.some(p => p.group === 'g')).toBe(true);
  });
  it('groupOfPin names the group of a step, nothing for a manual item', () => {
    const pins = replace([manual('a')], valid('g', [item('1')]));
    expect(groupOfPin(pins, 'grp-g-1')).toBe('g');
    expect(groupOfPin(pins, 'pin-a')).toBeUndefined();
    expect(groupOfPin(pins, 'missing')).toBeUndefined();
  });
});

describe('PUT /api/todos/group', () => {
  let server: Server;
  let url: string;
  let stored: Pin[] | undefined;
  beforeEach(async () => {
    stored = [manual('a')];
    const app = express();
    registerTodoGroupRoutes(app, {
      resolveSession: (src) => (src.ptyId === 'pty-1' || src.overlordId === 'ovr-1'
        ? { ovrId: 'ovr-1', pins: stored }
        : src.ptyId || src.overlordId || src.sessionId ? { status: 404, error: 'session not found' } : { status: 400, error: 'ptyId, overlordId or sessionId required' }),
      savePins: (_ovrId, pins) => { stored = pins; },
    });
    server = await new Promise<Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/todos/group`;
  });
  afterEach(async () => { await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))); });
  const put = (body: object) => fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  it('stores the steps on the session found by ptyId, replaces, then removes', async () => {
    let res = await put({ ptyId: 'pty-1', group: 'hy-deliver', title: 'start', items: [item('1', 'done'), item('2')] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, count: 2 });
    expect(stored!.map(p => p.id)).toEqual(['pin-a', 'grp-hy-deliver-1', 'grp-hy-deliver-2']);
    res = await put({ overlordId: 'ovr-1', group: 'hy-deliver', items: [] });
    expect(await res.json()).toEqual({ ok: true, count: 0 });
    expect(stored!.map(p => p.id)).toEqual(['pin-a']);
  });
  it('404 for an unknown session, 400 for no identity or a bad body; nothing is stored', async () => {
    expect((await put({ ptyId: 'nope', group: 'g', items: [item('1')] })).status).toBe(404);
    expect((await put({ group: 'g', items: [item('1')] })).status).toBe(400);
    expect((await put({ ptyId: 'pty-1', group: 'g', items: [item('1', 'bad')] })).status).toBe(400);
    expect(stored).toHaveLength(1);
  });
});
