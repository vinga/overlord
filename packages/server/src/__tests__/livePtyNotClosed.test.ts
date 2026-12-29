import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-live-pty-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
const { StateManager } = await import('../session/stateManager.js');
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

const ID = 'codex-1-live';
let sm: InstanceType<typeof StateManager>;
// Once, with room: on Windows the constructor lists processes via PowerShell.
beforeAll(() => { sm = new StateManager(() => {}); }, 60_000);

/** A Codex session resumed a day after its last turn: old transcript, old activity. */
function resumed(ptyLive: boolean) {
  sm.setHasLivePtyFn(id => ptyLive && id === ID);
  const session = sm.addManagedProviderSession(ID, '/repo', 4242, 'codex', 'Leader');
  const rollout = path.join(home, 'rollout-x.jsonl');
  fs.writeFileSync(rollout, '{"type":"session_meta","payload":{}}\n');
  const old = new Date(Date.now() - 86_400_000);
  fs.utimesSync(rollout, old, old);
  session.transcriptPath = rollout;
  session.lastActivity = old.toISOString();
  session.state = 'waiting';
}

describe('PID poll with a process list older than the spawn', () => {
  it('leaves a session with a live PTY open', () => {
    resumed(true);
    sm.updateAlivePids(new Set([1]));
    expect(sm.getSession(ID)?.state).toBe('waiting');
  });

  it('still closes a session whose PTY is gone', () => {
    resumed(false);
    sm.updateAlivePids(new Set([1]));
    expect(sm.getSession(ID)?.state).toBe('closed');
  });
});
