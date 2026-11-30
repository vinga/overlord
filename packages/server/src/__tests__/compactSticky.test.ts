import { describe, it, expect } from 'vitest';
import * as os from 'os';
import * as fs from 'fs';
import { join } from 'path';

// sessionStore resolves its baseDir from $HOME — stub it, or fixture records
// land in the real ~/.claude/overlord/overlord-sessions/.
const TMP = fs.mkdtempSync(join(os.tmpdir(), 'ovr-compact-'));
process.env.HOME = TMP;
process.env.USERPROFILE = TMP;

const { StateManager } = await import('../session/stateManager.js');

describe('PTY-detected compaction', () => {
  it('survives a session rebuild (Claude rewrites its pid file when it goes busy)', () => {
    const sm = new StateManager(() => {});
    const raw = { pid: 0, sessionId: 'sid-compact', cwd: '/tmp/compact-room', startedAt: Date.now() };
    sm.addOrUpdate(raw);
    sm.addPtyCompact('sid-compact', 'Compacting conversation… (0s)');
    expect(sm.getSession('sid-compact')?.isCompacting).toBe(true);

    sm.addOrUpdate(raw);

    const s = sm.getSession('sid-compact');
    expect(s?.isCompacting).toBe(true);
    expect(s?.ptyCompactBaseline).toBe(0);
  });
});
