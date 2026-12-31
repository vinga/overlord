import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { judgeWindowsOrphan, type WindowsProcess } from '../pty/processTree.js';

// liveAtShutdownStore resolves its paths from os.homedir() at module load, so
// each test gets an isolated fake home (via $HOME) and a fresh import. Without
// this the reaper would read the real ~/.claude/overlord/live-pty.json and
// could kill the developer's own live sessions.
let HOME: string;
const REAL_HOME = process.env.HOME;

async function loadReaper() {
  vi.resetModules();
  return await import('../session/bootReaper.js');
}

function heartbeatFile(): string {
  return path.join(HOME, '.claude', 'overlord', 'live-pty.json');
}

function writeHeartbeat(entries: Array<{ ovrId: string; sessionId: string; pid: number }>): void {
  fs.mkdirSync(path.dirname(heartbeatFile()), { recursive: true });
  fs.writeFileSync(heartbeatFile(), JSON.stringify({ updatedAt: new Date().toISOString(), entries }));
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
const spawned: ChildProcess[] = [];

/** Stand-in for an orphaned PTY child: its argv[0] carries the ___OVR: marker
 *  and the recorded sid, exactly what isOverlordPtyProcess matches on. */
function spawnFakeSession(sessionId: string): ChildProcess {
  const p = spawn('sh', ['-c', `exec -a "claude --resume ${sessionId} --name ___OVR:pty-test" sleep 120`], { stdio: 'ignore' });
  spawned.push(p);
  return p;
}

beforeEach(() => {
  HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-reap-'));
  process.env.HOME = HOME;
  process.env.USERPROFILE = HOME;
  delete process.env.OVERLORD_BOOT_REAP;
});

afterEach(() => {
  for (const p of spawned.splice(0)) {
    try { if (p.pid) process.kill(p.pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  process.env.HOME = REAL_HOME;
  process.env.USERPROFILE = REAL_HOME;
  fs.rmSync(HOME, { recursive: true, force: true });
});

describe('reapPreviousInstance', () => {
  // Windows has its own reaper, tested below.
  it.skipIf(process.platform === 'win32')('kills an orphan whose cmdline carries the marker and sid', async () => {
    const { reapPreviousInstance } = await loadReaper();
    const sid = 'aaaaaaaa-1111-2222-3333-444444444444';
    const orphan = spawnFakeSession(sid);
    await settle(400);
    writeHeartbeat([{ ovrId: 'ovr-test', sessionId: sid, pid: orphan.pid! }]);

    expect(reapPreviousInstance()).toBe(1);
    await settle(700);
    expect(alive(orphan.pid!)).toBe(false);
  });

  it('leaves the heartbeat file in place for the consume step', async () => {
    const { reapPreviousInstance } = await loadReaper();
    const sid = 'bbbbbbbb-1111-2222-3333-444444444444';
    const orphan = spawnFakeSession(sid);
    await settle(400);
    writeHeartbeat([{ ovrId: 'ovr-test', sessionId: sid, pid: orphan.pid! }]);

    reapPreviousInstance();
    // consumeLivePtyFallback still owns deletion — reaping must not consume.
    expect(fs.existsSync(heartbeatFile())).toBe(true);
  });

  it('skips a recycled pid whose cmdline does not match', async () => {
    const { reapPreviousInstance } = await loadReaper();
    // No ___OVR: marker, started after this process — the pid-reuse case.
    const stranger = spawn('sleep', ['120'], { stdio: 'ignore' });
    spawned.push(stranger);
    await settle(400);
    writeHeartbeat([{ ovrId: 'ovr-test', sessionId: 'cccccccc-1111-2222-3333-444444444444', pid: stranger.pid! }]);

    expect(reapPreviousInstance()).toBe(0);
    await settle(300);
    expect(alive(stranger.pid!)).toBe(true);
  });

  it('does nothing when OVERLORD_BOOT_REAP=0', async () => {
    const { reapPreviousInstance } = await loadReaper();
    const sid = 'dddddddd-1111-2222-3333-444444444444';
    const orphan = spawnFakeSession(sid);
    await settle(400);
    writeHeartbeat([{ ovrId: 'ovr-test', sessionId: sid, pid: orphan.pid! }]);

    process.env.OVERLORD_BOOT_REAP = '0';
    expect(reapPreviousInstance()).toBe(0);
    await settle(300);
    expect(alive(orphan.pid!)).toBe(true);
  });

  it('no-ops with no heartbeat and with an empty one', async () => {
    const { reapPreviousInstance } = await loadReaper();
    expect(reapPreviousInstance()).toBe(0);
    writeHeartbeat([]);
    expect(reapPreviousInstance()).toBe(0);
  });

  it('never signals this process', async () => {
    const { reapPreviousInstance } = await loadReaper();
    writeHeartbeat([{ ovrId: 'ovr-self', sessionId: 'self', pid: process.pid }]);
    expect(reapPreviousInstance()).toBe(0);
    expect(alive(process.pid)).toBe(true);
  });
});

describe('judgeWindowsOrphan', () => {
  const at = 1_800_000_000_000;
  const p = (over: Partial<WindowsProcess> = {}): WindowsProcess => ({
    startedAt: at - 60_000, parentStartedAt: null, commandLine: 'claude.exe --resume sid --name ___OVR:pty-1', ...over,
  });
  it('kills only a marked process whose server is gone', () => {
    expect(judgeWindowsOrphan(p(), at)).toBe('kill');
    expect(judgeWindowsOrphan(p({ commandLine: 'codex.exe resume x' }), at)).toBe('wait');
    expect(judgeWindowsOrphan(p({ commandLine: '' }), at)).toBe('wait');
    expect(judgeWindowsOrphan(p({ startedAt: 0 }), at)).toBe('wait');
  });
  it('leaves a process whose server still runs, and a number taken over later', () => {
    expect(judgeWindowsOrphan(p({ parentStartedAt: at - 90_000 }), at)).toBe('owned');
    // The parent's number was reused after the session started: the parent is gone.
    expect(judgeWindowsOrphan(p({ parentStartedAt: at - 1_000 }), at)).toBe('kill');
    expect(judgeWindowsOrphan(p({ startedAt: at + 60_000 }), at)).toBe('recycled');
  });
});

// Real processes. A session is started by a stand-in server that then exits.
describe.runIf(process.platform === 'win32')('reapPreviousInstanceWindows', () => {
  const orphans: number[] = [];
  afterEach(() => { for (const pid of orphans.splice(0)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } });

  async function spawnOrphan(marker: string, lifeMs = 60_000): Promise<{ pid: number; child: number }> {
    const session = `const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},${lifeMs})'],{stdio:'ignore'});`
      + `require('fs').writeFileSync(process.argv[1],process.pid+' '+c.pid);setTimeout(()=>{},${lifeMs})`;
    const file = path.join(HOME, `pids-${orphans.length}`);
    const server = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(session)},${JSON.stringify(file)},${JSON.stringify(marker)}],{stdio:'ignore',detached:true}).unref()`;
    await new Promise(r => spawn(process.execPath, ['-e', server], { stdio: 'ignore' }).on('exit', r));
    while (!fs.existsSync(file) || !fs.readFileSync(file, 'utf8').includes(' ')) await settle(50);
    const [pid, child] = fs.readFileSync(file, 'utf8').split(' ').map(Number);
    orphans.push(pid, child);
    return { pid, child };
  }

  it('kills an orphan with its child, leaves the rest, and the set can be resumed', async () => {
    const { reapPreviousInstanceWindows } = await loadReaper();
    const { consumeLivePtyFallback } = await import('../session/liveAtShutdownStore.js');
    const ours = await spawnOrphan('--name ___OVR:pty-test');
    writeHeartbeat([{ ovrId: 'ovr-a', sessionId: 'sid-a', pid: ours.pid }]);
    expect((await reapPreviousInstanceWindows()).reaped).toBe(1);
    expect(alive(ours.pid)).toBe(false);
    expect(alive(ours.child)).toBe(false);
    expect(consumeLivePtyFallback()).toEqual([{ ovrId: 'ovr-a', sessionId: 'sid-a' }]);
  });

  it('never kills an unmarked process, and waits for one that closes by itself', async () => {
    const { reapPreviousInstanceWindows } = await loadReaper();
    const stays = await spawnOrphan('codex');
    writeHeartbeat([{ ovrId: 'ovr-a', sessionId: 'sid-a', pid: stays.pid }]);
    expect((await reapPreviousInstanceWindows({ waitMs: 300 })).reaped).toBe(0);
    expect(alive(stays.pid)).toBe(true);
    setTimeout(() => process.kill(stays.pid, 'SIGKILL'), 1000);
    await reapPreviousInstanceWindows({ waitMs: 60_000, query: () => Promise.reject(new Error('no answer')) });
    expect(alive(stays.pid)).toBe(false);
  });

  it('leaves a session of a server that still runs, and a number taken over later', async () => {
    const { reapPreviousInstanceWindows } = await loadReaper();
    const p = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)', '--', '___OVR:pty-test'], { stdio: 'ignore' });
    spawned.push(p);
    await settle(300);
    const entry = [{ ovrId: 'ovr-a', sessionId: 'sid-a', pid: p.pid! }];
    writeHeartbeat(entry);
    expect(await reapPreviousInstanceWindows({ waitMs: 100 })).toEqual({ reaped: 0, recycled: new Set() });
    const before = new Date(Date.now() - 60_000);
    fs.utimesSync(heartbeatFile(), before, before);
    expect(await reapPreviousInstanceWindows({ waitMs: 100 })).toEqual({ reaped: 0, recycled: new Set([p.pid]) });
    expect(alive(p.pid!)).toBe(true);
  });

  it('asks Windows nothing when no recorded process is alive', async () => {
    const { reapPreviousInstanceWindows } = await loadReaper();
    const query = vi.fn();
    writeHeartbeat([{ ovrId: 'ovr-a', sessionId: 'sid-a', pid: 2_147_483_646 }]);
    expect((await reapPreviousInstanceWindows({ query })).reaped).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });
});
