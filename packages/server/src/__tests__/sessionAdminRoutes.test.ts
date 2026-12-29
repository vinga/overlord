import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerSessionAdminRoutes, resolveSessionRef, type SessionAdminDeps, type SessionRef } from '../api/sessionAdminRoutes.js';

const live = (overlordId: string, name: string, state = 'waiting'): SessionRef =>
  ({ kind: 'live', sessionId: `sid-${overlordId}`, overlordId, name, state, room: 'overlord' });
const archived = (overlordId: string, name: string): SessionRef =>
  ({ kind: 'archived', sessionId: `sid-${overlordId}`, overlordId, name, state: 'archived', room: 'C:/projekty/x' });

const LIVE = [live('ovr-a', 'Kaldris'), live('ovr-b', 'Twin'), live('ovr-c', 'twin'), live('ovr-w', 'Busy', 'working'), live('ovr-me', 'Me'), live('ovr-x', 'Shut', 'closed')];
const ARCHIVED = [archived('ovr-old', 'Old one')];

describe('resolveSessionRef', () => {
  it('matches an overlordId or a sessionId exactly, then a name case-insensitively', () => {
    expect(resolveSessionRef('ovr-a', LIVE, ARCHIVED).map(s => s.overlordId)).toEqual(['ovr-a']);
    expect(resolveSessionRef('sid-ovr-old', LIVE, ARCHIVED).map(s => s.overlordId)).toEqual(['ovr-old']);
    expect(resolveSessionRef('kaldris', LIVE, ARCHIVED).map(s => s.overlordId)).toEqual(['ovr-a']);
    expect(resolveSessionRef('TWIN', LIVE, ARCHIVED).map(s => s.overlordId)).toEqual(['ovr-b', 'ovr-c']);
  });

  it('no partial names, no empty query', () => {
    expect(resolveSessionRef('Kald', LIVE, ARCHIVED)).toEqual([]);
    expect(resolveSessionRef('  ', LIVE, ARCHIVED)).toEqual([]);
  });
});

describe('session admin routes', () => {
  let server: Server;
  let base: string;
  let deps: { [K in keyof SessionAdminDeps]: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    deps = {
      listLive: vi.fn(() => LIVE),
      listArchived: vi.fn(() => ARCHIVED),
      callerOvrId: vi.fn((src: Record<string, unknown>) => (src.ptyId === 'pty-me' ? 'ovr-me' : undefined)),
      archive: vi.fn(async (sessionId: string) => ({ status: 200, body: { ok: true, pending: true, sessionId } })),
      unarchive: vi.fn((sessionId: string) => ({ status: 200, body: { ok: true, sessionId } })),
      open: vi.fn(async (sessionId: string) => ({ status: 200, body: { ok: true, sessionId } })),
      deleteLive: vi.fn(),
      deleteArchived: vi.fn((sessionId: string) => ({ status: 200, body: { ok: true, sessionId } })),
    };
    const app = express();
    registerSessionAdminRoutes(app, deps as unknown as SessionAdminDeps);
    server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => { server.close(); });

  const post = async (action: string, body: object) => {
    const res = await fetch(`${base}/api/sessions/admin/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };

  it('find lists live sessions, archived ones on request', async () => {
    const all = await (await fetch(`${base}/api/sessions/find`)).json() as { matches: SessionRef[] };
    expect(all.matches).toHaveLength(LIVE.length);
    const withArchived = await (await fetch(`${base}/api/sessions/find?archived=1&q=Old%20one`)).json() as { matches: SessionRef[] };
    expect(withArchived.matches.map(s => s.overlordId)).toEqual(['ovr-old']);
  });

  it('delete without yes is a dry run', async () => {
    const r = await post('delete', { ref: 'Kaldris', ptyId: 'pty-me' });
    expect(r).toMatchObject({ status: 200, body: { dryRun: true, session: { overlordId: 'ovr-a' } } });
    expect(deps.deleteLive).not.toHaveBeenCalled();
  });

  it('delete with yes: live through deleteSession, archived through deleteArchive', async () => {
    expect((await post('delete', { ref: 'ovr-a', yes: true, ptyId: 'pty-me' })).status).toBe(200);
    expect(deps.deleteLive).toHaveBeenCalledWith('sid-ovr-a', 'session:delete (via ovr, by ovr-me)');
    expect((await post('delete', { ref: 'Old one', yes: true })).status).toBe(200);
    expect(deps.deleteArchived).toHaveBeenCalledWith('sid-ovr-old', 'via ovr, by unknown session');
  });

  it('an ambiguous name stops with the candidates; an unknown one is 404', async () => {
    const r = await post('delete', { ref: 'twin', yes: true });
    expect(r.status).toBe(409);
    expect(r.body.candidates.map((c: SessionRef) => c.overlordId)).toEqual(['ovr-b', 'ovr-c']);
    expect((await post('archive', { ref: 'nobody' })).status).toBe(404);
    expect(deps.deleteLive).not.toHaveBeenCalled();
  });

  it('a working session needs force', async () => {
    expect((await post('delete', { ref: 'Busy', yes: true })).status).toBe(423);
    expect((await post('archive', { ref: 'Busy' })).status).toBe(423);
    expect((await post('delete', { ref: 'Busy', yes: true, force: true })).status).toBe(200);
  });

  it('your own session needs self — by flag or by the ref "self"', async () => {
    expect((await post('delete', { ref: 'ovr-me', yes: true, ptyId: 'pty-me' })).status).toBe(403);
    expect((await post('archive', { ref: 'Me', ptyId: 'pty-me' })).status).toBe(403);
    expect((await post('archive', { ref: 'self', ptyId: 'pty-me' })).body).toMatchObject({ ok: true, session: { overlordId: 'ovr-me' } });
    expect(deps.archive).toHaveBeenCalledWith('sid-ovr-me');
    expect((await post('archive', { ref: 'self' })).status).toBe(400);
  });

  it('open resumes a closed session, unarchives an archived one first, leaves a running one alone', async () => {
    expect((await post('open', { ref: 'Kaldris' })).body).toMatchObject({ alreadyOpen: true });
    expect(deps.open).not.toHaveBeenCalled();
    expect((await post('open', { ref: 'Shut' })).status).toBe(200);
    expect(deps.open).toHaveBeenLastCalledWith('sid-ovr-x');
    expect(deps.unarchive).not.toHaveBeenCalled();
    expect((await post('open', { ref: 'Old one' })).status).toBe(200);
    expect(deps.unarchive).toHaveBeenCalledWith('sid-ovr-old');
    expect(deps.open).toHaveBeenLastCalledWith('sid-ovr-old');
    deps.open.mockResolvedValueOnce({ status: 409, body: { error: 'no transcript' } });
    expect((await post('open', { ref: 'Shut' })).status).toBe(409);
  });

  it('archive / unarchive call the shared handlers; archiving an archived one is a no-op', async () => {
    expect((await post('archive', { ref: 'Kaldris' })).body).toMatchObject({ ok: true, pending: true });
    expect((await post('archive', { ref: 'Old one' })).body).toMatchObject({ alreadyArchived: true });
    expect((await post('unarchive', { ref: 'Old one' })).status).toBe(200);
    expect(deps.unarchive).toHaveBeenCalledWith('sid-ovr-old');
    expect((await post('unarchive', { ref: 'Kaldris' })).status).toBe(409);
  });
});
