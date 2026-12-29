import { describe, it, expect } from 'vitest';
import * as os from 'os';
import * as fs from 'fs';
import { join } from 'path';

// sessionStore resolves its baseDir from $HOME — stub it before importing.
const TMP = fs.mkdtempSync(join(os.tmpdir(), 'ovr-spawnnames-'));
process.env.HOME = TMP;
process.env.USERPROFILE = TMP;

const { StateManager } = await import('../session/stateManager.js');

const CWD = join(TMP, 'room');
let n = 0;

function setup(pids: Record<number, string>) {
  const sm = new StateManager(() => {});
  sm.setPtyPidLookup(pid => pids[pid]);
  const spawn = (pty: string, name: string) => {
    const ovrId = sm.mintReservedOvrId(pty);
    sm.trackPendingPtySpawn(CWD, pty);
    sm.trackPendingSpawnName(ovrId, name);
    return ovrId;
  };
  // Claude's first {pid}.json: no --name yet.
  const land = (pid: number) => {
    const sessionId = `sid-${n++}`;
    sm.addOrUpdate({ pid, sessionId, cwd: CWD, startedAt: 1000 + pid, kind: 'interactive' } as never);
    const s = sm.getSession(sessionId)!;
    return { ovrId: s.overlordId, name: s.proposedName, type: s.sessionType };
  };
  return { spawn, land };
}

// addOrUpdate asks Windows for the process tree, which can take seconds under load.
describe('several spawns in one folder, first session file without a name', { timeout: 30_000 }, () => {
  it('each session gets its own name and ovrId, in any order', () => {
    const { spawn, land } = setup({ 101: 'pty-a', 102: 'pty-b', 103: 'pty-c' });
    const a = spawn('pty-a', 'ep1');
    const b = spawn('pty-b', 'ep2');
    const c = spawn('pty-c', 'ep3');
    expect(land(102)).toEqual({ ovrId: b, name: 'ep2', type: 'embedded' });
    expect(land(101)).toEqual({ ovrId: a, name: 'ep1', type: 'embedded' });
    expect(land(103)).toEqual({ ovrId: c, name: 'ep3', type: 'embedded' });
  });

  it('an unknown pid takes the reservation only when a single spawn is waiting', () => {
    const { spawn, land } = setup({});
    const a = spawn('pty-d', 'one');
    expect(land(201)).toMatchObject({ ovrId: a, name: 'one' });
    const ids = [spawn('pty-e', 'two'), spawn('pty-f', 'three')];
    expect(ids).not.toContain(land(202).ovrId);
  });
});
