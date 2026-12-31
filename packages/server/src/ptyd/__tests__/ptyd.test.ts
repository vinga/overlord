import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isWindows } from '../../__tests__/helpers/platform.js';

// A real PTY host on a temp socket; sessions are /bin/sh.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptyd-'));
process.env.OVERLORD_PTYD_SOCKET = path.join(dir, 'ptyd.sock');
const { RemotePtyManager } = await import('../remotePtyManager.js');

const until = async (ok: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 50));
  }
};

// macOS/Linux only: a Unix socket and /bin/sh (see docs/session-lifecycle.md, "PTY host").
describe.skipIf(isWindows)('PTY host', () => {
  let host: ChildProcess;
  beforeAll(async () => {
    const entry = path.resolve(__dirname, '../host.ts');
    host = spawn(path.resolve(__dirname, '../../../../../node_modules/.bin/tsx'), [entry], {
      env: { ...process.env, HOME: dir, OVERLORD_PTYD_SOCKET: process.env.OVERLORD_PTYD_SOCKET },
      stdio: 'ignore',
    });
    await until(() => fs.existsSync(process.env.OVERLORD_PTYD_SOCKET!), 15000);
  }, 20000);
  afterAll(() => { host.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });

  it('runs a session, keeps it across a reconnect, then ends it', async () => {
    const a = await RemotePtyManager.connect();
    let out = '';
    let pid = 0;
    a.on('output', (_id: string, d: string) => { out += d; });
    a.on('pid-ready', (_id: string, p: number) => { pid = p; });
    a.setOwner('t1', 'ovr-1');  // mapped before the spawn, like spawnSession does
    a.spawn('t1', dir, 80, 24, ['-c', 'echo hello-from-host; sleep 30'], '/bin/sh');
    await until(() => out.includes('hello-from-host') && pid > 0);
    expect(a.has('t1')).toBe(true);
    expect(a.getPid('t1')).toBe(pid);

    // "Server restart": drop the connection, connect again.
    a.disconnect();
    const b = await RemotePtyManager.connect();
    expect(b.adopted).toHaveLength(1);
    expect(b.adopted[0]).toMatchObject({ id: 't1', ovrId: 'ovr-1', pid, cols: 80, rows: 24 });
    expect(b.adopted[0].buffer).toContain('hello-from-host');
    expect(b.has('t1')).toBe(true);
    // Still alive: the shell's pid answers signal 0.
    expect(() => process.kill(pid, 0)).not.toThrow();

    let exited = false;
    b.on('exit', (id: string) => { if (id === 't1') exited = true; });
    b.write('t1', 'x');
    b.kill('t1');
    expect(b.has('t1')).toBe(false);
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
    expect(exited || !b.has('t1')).toBe(true);

    b.stopHost();
    await until(() => host.exitCode !== null || host.signalCode !== null);
  }, 30000);
});
