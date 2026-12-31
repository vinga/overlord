import { afterAll, beforeAll, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-no-transcript-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
const { StateManager } = await import('../session/stateManager.js');
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

let sm: InstanceType<typeof StateManager>;
beforeAll(() => { sm = new StateManager(() => {}); }, 60_000);

it('shows a running session nobody typed in yet as waiting after a restart', () => {
  const raw = { pid: 4242, sessionId: 'sid-empty', cwd: home, startedAt: Date.now() };
  sm.addOrUpdate(raw);
  // As loaded at boot from its record: closed, no process known.
  const s = sm.getSession('sid-empty')!;
  s.state = 'closed';
  s.pid = 0;
  sm.addOrUpdate(raw);
  expect(sm.getSession('sid-empty')?.state).toBe('waiting');
  // A late report from a process already seen to end does not reopen it.
  sm.getSession('sid-empty')!.state = 'closed';
  sm.addOrUpdate(raw);
  expect(sm.getSession('sid-empty')?.state).toBe('closed');
});
