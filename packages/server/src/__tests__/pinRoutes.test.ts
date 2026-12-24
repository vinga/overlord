import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerPinRoutes } from '../api/pinRoutes.js';
import { MAX_PINS } from '../session/pins.js';
import type { Pin } from '../types.js';

const pin = (id: string, over: Partial<Pin> = {}): Pin => ({ id, url: `https://x.dev/${id}`, title: id, kind: 'link', createdAt: 5, ...over });
const URL = 'https://x.dev/doc';
const PR = 'https://github.com/o/r/pull/1';

let server: Server;
let base: string;
let session: Pin[];
let room: Pin[];
let roomWritable: boolean;

beforeEach(async () => {
  session = []; room = []; roomWritable = true;
  const app = express();
  registerPinRoutes(app, {
    resolve: src => (src.cwd === '/room' || (src.overlordId === 'ovr-1' && src.room === true)
      ? { kind: 'room', cwd: '/room', pins: room }
      : src.overlordId === 'ovr-1' ? { kind: 'session', ovrId: 'ovr-1', pins: session }
      : { status: 404, error: 'session not found' }),
    save: (t, pins) => {
      if (t.kind === 'session') { session = pins; return true; }
      if (roomWritable) room = pins;
      return roomWritable;
    },
  });
  server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => { server.close(); });

const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() as Record<string, any> };
};
const add = (body: object) => call('POST', '/api/pins', { overlordId: 'ovr-1', ...body });
const move = (id: string, to: string) => call('POST', `/api/pins/${id}/move`, { overlordId: 'ovr-1', to });

describe('default level', () => {
  it.each([
    ['link', { url: URL }, 'room'],
    ['file', { url: 'file:///a/b.md' }, 'room'],
    ['note', { kind: 'text', text: 'hi' }, 'room'],
    ['ticket', { url: 'https://j.dev/browse/AB-1' }, 'session'],
    ['PR', { url: PR }, 'session'],
    ['branch', { url: 'https://github.com/o/r/tree/feat/x' }, 'session'],
    ['TODO', { kind: 'todo', text: 'do it' }, 'session'],
  ])('%s', async (_n, body, level) => {
    expect((await add(body)).body.level).toBe(level);
    expect([session.length, room.length]).toEqual(level === 'room' ? [0, 1] : [1, 0]);
  });

  it('a named level wins, in both spellings', async () => {
    expect((await add({ url: URL, level: 'session' })).body.level).toBe('session');
    expect((await add({ url: PR, room: '1' })).body.level).toBe('room');
    expect((await add({ url: PR, level: 'office' })).status).toBe(400);
  });

  it('re-pinning without a level updates the pin where the user moved it', async () => {
    const id = (await add({ url: URL })).body.pin.id;
    await move(id, 'session');
    expect((await add({ url: URL, title: 'New' })).body.level).toBe('session');
    expect(room).toEqual([]);
    expect(session.map(p => p.title)).toEqual(['New']);
    const prId = (await add({ url: PR })).body.pin.id;
    await move(prId, 'room');
    expect((await add({ url: PR })).body.level).toBe('room');
    expect(session).toHaveLength(1);
  });

  it('naming the room raises the session pin instead of copying it', async () => {
    session = [pin('doc')];
    await add({ url: URL, level: 'room' });
    expect(session).toEqual([]);
    expect(room.map(p => p.id)).toEqual(['doc']);
  });

  it('a full room refuses; nothing lands elsewhere', async () => {
    room = Array.from({ length: MAX_PINS }, (_, i) => pin(`p${i}`));
    const r = await add({ url: URL });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/this room is full/);
    expect(session).toEqual([]);
  });
});

describe('move', () => {
  it('keeps what the pin carries, both ways', async () => {
    const todo = pin('t', { kind: 'todo', url: '', text: 'ship', done: true, doneAt: 9, doneBy: 'agent', owner: 'agent' });
    session = [todo];
    expect((await move('t', 'room')).body.level).toBe('room');
    expect([session, room]).toEqual([[], [todo]]);
    await move('t', 'session');
    expect([session, room]).toEqual([[todo], []]);
  });

  it('merges with an equal pin already there', async () => {
    session = [pin('a', { url: URL, title: 'Mine', createdAt: 9 })];
    room = [pin('b', { url: URL, title: 'Old', createdAt: 2 })];
    await move('a', 'room');
    expect(session).toEqual([]);
    expect(room).toEqual([pin('b', { url: URL, title: 'Mine', createdAt: 2 })]);
  });

  it('refuses a step group, an unknown pin, a full target and a bad direction', async () => {
    session = [pin('g', { kind: 'todo', url: '', text: 's', group: 'run' }), pin('a')];
    room = Array.from({ length: MAX_PINS }, (_, i) => pin(`p${i}`));
    expect((await move('g', 'room')).status).toBe(409);
    expect((await move('nope', 'room')).status).toBe(404);
    expect((await move('a', 'room')).status).toBe(409);
    expect((await move('a', 'up')).status).toBe(400);
    expect(session).toHaveLength(2);
  });

  it('a failed room write leaves the pin in the session', async () => {
    session = [pin('a')];
    roomWritable = false;
    expect((await move('a', 'room')).status).toBe(500);
    expect(session).toHaveLength(1);
  });
});

describe('finding a pin on either level', () => {
  it('level=all lists both; PATCH and DELETE reach a room pin through the session', async () => {
    session = [pin('s')];
    room = [pin('t', { kind: 'todo', url: '', text: 'x' }), pin('r')];
    const all = (await call('GET', '/api/pins?overlordId=ovr-1&level=all')).body;
    expect([all.pins.length, all.roomPins.length]).toEqual([1, 2]);
    expect((await call('GET', '/api/pins?overlordId=ovr-1')).body.pins).toHaveLength(1);
    await call('PATCH', '/api/pins/t', { overlordId: 'ovr-1', done: true });
    expect(room[0].done).toBe(true);
    expect((await call('DELETE', '/api/pins/r?overlordId=ovr-1')).status).toBe(200);
    expect(room).toHaveLength(1);
    expect((await call('DELETE', '/api/pins/t?overlordId=ovr-1&level=session')).status).toBe(404);
  });
});
