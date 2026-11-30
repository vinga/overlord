import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import { join } from 'path';

const tmp = fs.mkdtempSync(join(os.tmpdir(), 'ovr-move-group-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
const { StateManager } = await import('../session/stateManager.js');
const { sessionStore } = await import('../session/sessionStore.js');

function setup() {
  const sm = new StateManager(() => {});
  for (const [sessionId, cwd] of [['source', '/tmp/source'], ['destination', '/tmp/destination'], ['second', '/tmp/destination']]) {
    sm.addOrUpdate({ pid: 0, sessionId, cwd, startedAt: Date.now() });
  }
  sm.setSessionGroup('source', 'Original');
  sm.setSessionGroup('destination', 'Existing');
  sm.setSessionGroup('second', 'Existing');
  const ovr = sm.getSession('source')!.overlordId!;
  return { sm, ovr, record: () => sessionStore.getByOverlordId(ovr)! };
}

describe('moving a session with an optional destination group', () => {
  it('lists unique groups and persists the room and selected group together', () => {
    const { sm, ovr, record } = setup();
    expect(sm.listRooms().find(r => r.cwd === '/tmp/destination')?.groups).toEqual(['Existing']);
    expect(sm.moveSessionToRoom(ovr, '/tmp/destination', 'Existing').ok).toBe(true);
    expect(record()).toMatchObject({ cwd: '/tmp/source', roomCwd: '/tmp/destination', group: 'Existing' });
    const rebuilt = new StateManager(() => {});
    rebuilt.addOrUpdate({ pid: 0, sessionId: 'source', cwd: '/tmp/source', startedAt: Date.now() });
    const room = rebuilt.getSnapshot().rooms.find(r => r.cwd === '/tmp/destination');
    expect(room?.sessions.find(s => s.overlordId === ovr)?.group).toBe('Existing');
  });

  it('preserves the current group when omitted, and explicitly ungroups on null', () => {
    const { sm, ovr, record } = setup();
    expect(sm.moveSessionToRoom(ovr, '/tmp/destination').ok).toBe(true);
    expect(record().group).toBe('Original');
    expect(sm.moveSessionToRoom(ovr, null, null).ok).toBe(true);
    expect(record().group).toBeUndefined();
    expect(record().roomCwd).toBeUndefined();
  });

  it('does not move the session if a selected group disappeared or belongs to another room', () => {
    const { sm, ovr, record } = setup();
    const before = { ...record() };
    expect(sm.moveSessionToRoom(ovr, '/tmp/destination', 'Missing')).toMatchObject({ ok: false, status: 409 });
    expect(record()).toEqual(before);
    expect(sm.moveSessionToRoom(ovr, '/tmp/destination', 'Original')).toMatchObject({ ok: false, status: 409 });
    expect(record()).toEqual(before);
  });

  it('allows picking an existing home-room group when returning home', () => {
    const { sm, ovr, record } = setup();
    sm.addOrUpdate({ pid: 0, sessionId: 'home-peer', cwd: '/tmp/source', startedAt: Date.now() });
    sm.setSessionGroup('home-peer', 'Home group');
    sm.moveSessionToRoom(ovr, '/tmp/destination');
    expect(sm.moveSessionToRoom(ovr, null, 'Home group').ok).toBe(true);
    expect(record().roomCwd).toBeUndefined();
    expect(record().group).toBe('Home group');
  });
});
