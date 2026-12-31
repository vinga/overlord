import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isWindows } from '../../__tests__/helpers/platform.js';
import { commandLine } from '../windowsHost.js';

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (ok: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 50));
  }
};

it('quotes every argument of the host command line', () => {
  expect(commandLine(['C:\\Program Files\\node.exe', '--import', 'x'])).toBe('"C:\\Program Files\\node.exe" "--import" "x"');
});

// The real thing: WMI starts the host, the "server" dies with its process tree.
describe.runIf(isWindows)('PTY host on Windows', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ptydw-'));
  const saved = { home: process.env.USERPROFILE, argv: process.execArgv };
  const dir = path.join(home, '.claude', 'overlord');
  let mod: typeof import('../remotePtyManager.js');
  let proto: typeof import('../protocol.js');

  beforeAll(async () => {
    process.env.USERPROFILE = home;
    process.env.PTYD_TEST_MARK = 'zażółć';
    delete process.env.OVERLORD_PTYD_SOCKET;
    // The host runs with this process's node flags; vitest has no tsx loader.
    process.execArgv = ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href];
    mod = await import('../remotePtyManager.js');
    proto = await import('../protocol.js');
  });
  afterAll(async () => {
    await mod.stopStrayHost();
    process.env.USERPROFILE = saved.home;
    process.execArgv = saved.argv;
    delete process.env.PTYD_TEST_MARK;
    fs.rmSync(home, { recursive: true, force: true });
  }, 30_000);

  it('keeps a session through a killed server, one host only, key required', async () => {
    expect(proto.socketPath()).toMatch(/^\\\\\.\\pipe\\overlord-ptyd-[0-9a-f]{12}$/);
    const a = await mod.RemotePtyManager.connect();
    // The environment got there, and its file is gone.
    expect(fs.readdirSync(dir).filter(f => f.startsWith('ptyd-env'))).toEqual([]);
    let out = '', pid = 0;
    a.on('output', (_id: string, d: string) => { out += d; });
    a.on('pid-ready', (_id: string, p: number) => { pid = p; });
    a.setOwner('t1', 'ovr-1');
    // A session with a process of its own below it, like claude with an MCP server.
    const script = path.join(home, 'session.cjs');
    fs.writeFileSync(script, `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
console.log('mark='+process.env.PTYD_TEST_MARK+' child='+c.pid+';'); process.stdin.on('data',d=>console.log('GOT '+String(d).trim()));`);
    a.spawn('t1', home, 120, 24, [script], process.execPath);
    await until(() => /child=\d+;/.test(out) && pid > 0);
    expect(out).toContain('mark=zażółć');
    const child = Number(/child=(\d+);/.exec(out)![1]);

    // No key, no answer.
    for (const first of [{ t: 'auth', key: 'wrong' }, { t: 'stop' }]) {
      const got = await new Promise<string>(resolve => {
        const s = net.connect(proto.socketPath(), () => s.write(JSON.stringify(first) + '\n'));
        let d = '';
        s.on('data', x => { d += x; });
        s.on('error', () => { /* close follows */ });
        s.on('close', () => resolve(d));
      });
      expect(got).toBe('');
    }
    expect(a.connected).toBe(true);

    // A second host finds the pipe taken and leaves.
    const second = spawn(process.execPath, [...process.execArgv, proto.hostEntry()], { stdio: 'ignore', windowsHide: true });
    await until(() => second.exitCode !== null);
    expect(second.exitCode).toBe(1);
    expect(a.connected).toBe(true);

    // The host is not in this process's tree, so `taskkill /T` cannot reach it.
    const parent = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ProcessId=${a.hostPid}').ParentProcessId`], { encoding: 'utf8' });
    expect(Number(parent)).not.toBe(process.pid);

    a.disconnect();
    const b = await mod.RemotePtyManager.connect();
    expect(b.hostPid).toBe(a.hostPid);
    expect(b.adopted).toHaveLength(1);
    expect(b.adopted[0]).toMatchObject({ id: 't1', ovrId: 'ovr-1', pid });
    expect(b.adopted[0].buffer).toContain('mark=zażółć');
    let out2 = '';
    b.on('output', (_id: string, d: string) => { out2 += d; });
    b.write('t1', 'jaźń\r');
    await until(() => out2.includes('GOT jaźń'));

    // The server hears of the loss while the session is still on its list.
    let known: boolean | undefined;
    b.on('host-lost', () => { known = b.has('t1'); });

    // Stop ends the host, the session and what runs below it.
    expect(await mod.stopStrayHost()).toBe(true);
    await until(() => !alive(b.hostPid) && !alive(pid) && !alive(child));
    await until(() => known !== undefined);
    expect(known).toBe(true);
    expect(await mod.stopStrayHost()).toBe(false);
  }, 90_000);
});
