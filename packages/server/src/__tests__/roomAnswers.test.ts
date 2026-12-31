import express from 'express';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerViewRoutes } from '../api/viewRoutes.js';
import { answerHeads, MAX_ROOM_ANSWERS, MAX_SESSION_ANSWERS, sanitizeAnswers } from '../session/roomAnswers.js';
import { readRoomConfig, slugForCwd, writeRoomConfig } from '../session/roomConfig.js';
import type { RoomAnswer, SessionView } from '../types.js';

const id = (n: number) => `answer-${20261231000000 + n}`;
const answer = (n: number): RoomAnswer => ({ surfaceId: id(n), title: `T${n}`, markdown: `text ${n}`, updatedAt: n });
const view = (n: number): SessionView => ({ surfaceId: id(n), component: 'Markdown', title: `T${n}`, data: { markdown: `text ${n}` }, updatedAt: n, source: 'push' });
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

let server: Server;
let base: string;
let views: SessionView[];
let room: RoomAnswer[];
let writable: boolean;
beforeEach(async () => {
  views = []; room = []; writable = true;
  const app = express();
  registerViewRoutes(app, {
    resolveSession: s => (s.overlordId === 'ovr-1' ? { ovrId: 'ovr-1', views } : { status: 404, error: 'session not found' }),
    saveViews: (_o, v) => { if (writable) views = v; return writable; },
    resolveRoom: s => (s.cwd === '/room' || s.overlordId === 'ovr-1' ? { cwd: '/room', answers: room } : { status: 404, error: 'unknown cwd' }),
    saveRoomAnswers: (_c, a) => { if (writable) room = a; return writable; },
    sessionName: () => 'My session',
  });
  server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => { server.close(); });
const call = async (method: string, url: string, body?: unknown) => {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() as Record<string, any> };
};
const put = (n: number, over: object = {}) => call('PUT', '/api/views', { overlordId: 'ovr-1', level: 'room', surfaceId: id(n), component: 'Markdown', title: `T${n}`, data: { markdown: `text ${n}` }, ...over });
const move = (n: number, to: string, over: object = {}) => call('POST', `/api/views/${id(n)}/move`, { overlordId: 'ovr-1', to, ...over });

describe('answers pinned to a room', () => {
  it('stores, reads, and removes one', async () => {
    expect((await put(1)).status).toBe(200);
    expect(room[0]).toMatchObject({ surfaceId: id(1), markdown: 'text 1', fromOverlordId: 'ovr-1', fromName: 'My session' });
    expect(views).toEqual([]);
    expect((await call('GET', `/api/views/${id(1)}/text?cwd=/room`)).body.markdown).toBe('text 1');
    expect((await call('DELETE', `/api/views/${id(1)}?level=room&cwd=/room`)).status).toBe(200);
    expect(room).toEqual([]);
    expect((await call('GET', `/api/views/${id(1)}/text?cwd=/room`)).status).toBe(404);
  });
  it('takes only pinned answers', async () => {
    expect((await put(1, { surfaceId: 'status' })).status).toBe(400);
    expect((await put(1, { component: 'Diff', data: { diff: 'x' } })).status).toBe(400);
    expect((await call('POST', '/api/views/status/move', { overlordId: 'ovr-1', to: 'room' })).status).toBe(400);
  });
  it('moves both ways, leaving no copy', async () => {
    views = [view(1)];
    expect((await move(1, 'room')).status).toBe(200);
    expect([views.length, room.length]).toEqual([0, 1]);
    expect(room[0].updatedAt).toBe(1);
    expect((await move(1, 'room')).status).toBe(200); // already there
    expect((await move(1, 'session', { cwd: '/room' })).status).toBe(200);
    expect([views, room]).toEqual([[view(1)], []]);
    expect((await move(2, 'session')).status).toBe(404);
  });
  it('keeps the answer where it is when the target is full', async () => {
    room = range(MAX_ROOM_ANSWERS).map(answer);
    views = [view(99)];
    expect((await put(98)).body.error).toContain('at most 20');
    expect((await move(99, 'room')).status).toBe(400);
    expect([views.length, room.length]).toEqual([1, 20]);
    views = range(MAX_SESSION_ANSWERS).map(n => view(n + 50));
    expect((await move(1, 'session')).body.error).toContain('at most 5');
    expect([views.length, room.length]).toEqual([5, 20]);
  });
  it('keeps the answer where it is when the write fails', async () => {
    views = [view(1)]; room = [answer(2)]; writable = false;
    expect((await put(3)).status).toBe(500);
    expect((await move(1, 'room')).status).toBe(500);
    expect((await move(2, 'session')).status).toBe(500);
    expect([views, room]).toEqual([[view(1)], [answer(2)]]);
  });
});

describe('room config', () => {
  it('drops bad entries', () => {
    expect(sanitizeAnswers('x')).toBeUndefined();
    expect(sanitizeAnswers([null, answer(1), answer(1), { ...answer(2), markdown: 5 }, { ...answer(3), surfaceId: '../x' }])).toEqual([answer(1)]);
  });
  it('heads carry no text and keep their identity', () => {
    const list = [answer(1)];
    expect(answerHeads(list)[0]).not.toHaveProperty('markdown');
    expect(answerHeads(list)).toBe(answerHeads(list));
  });
  it('survives writes of pins, notes and an old file without answers', () => {
    const cwd = '/tmp/answers-room';
    const file = path.join(os.homedir(), '.claude', 'overlord', 'rooms', `${slugForCwd(cwd)}.config.json`);
    writeRoomConfig(cwd, { ...readRoomConfig(cwd), answers: [answer(1)] });
    writeRoomConfig(cwd, { ...readRoomConfig(cwd), description: 'note' });
    writeRoomConfig(cwd, { ...readRoomConfig(cwd), pins: [{ id: 'p', url: 'https://x.dev', title: 'x', kind: 'link', createdAt: 1 }] });
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved).toMatchObject({ description: 'note', answers: [answer(1)] });
    expect(saved.pins).toHaveLength(1);
    fs.writeFileSync(path.join(path.dirname(file), 'old-room.config.json'), '{"prefix":"p","description":"d"}');
    expect(readRoomConfig('old-room').answers).toBeUndefined();
  });
});
