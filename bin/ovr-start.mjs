#!/usr/bin/env node
// ovr-start — (re)start Overlord: server :3173 + client :5173, on Windows,
// macOS and Linux. Paths come from this file's location, so the checkout can
// live anywhere.
//
//   node bin/ovr-start.mjs                 or   npm start
//   node bin/ovr-start.mjs --server-only   keep the client (Vite) running
//
// Whatever is listening on those ports is stopped first, then both start
// detached (they outlive the terminal), logs in the OS temp folder.
//
// Safe to run from a terminal inside Overlord: stopping the server kills its
// whole process tree, this script included. So the stop + start runs in a
// worker launched outside that tree (WMI on Windows, setsid elsewhere); this
// process only waits for the worker's result and may die meanwhile.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SCRIPT), '..');
const isWin = process.platform === 'win32';
const TIMEOUT_MS = Number(process.env.OVR_START_TIMEOUT ?? 90) * 1000;
const RESULT = join(tmpdir(), 'overlord-start-result.txt');
const WORKER_LOG = join(tmpdir(), 'overlord-start-worker.log');

const PARTS = [
  { name: 'server', port: 3173, path: '/api/info', workspace: 'packages/server' },
  { name: 'client', port: 5173, path: '/', workspace: 'packages/client' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Vite listens on [::1] only, the server on 127.0.0.1: try both.
async function isUp({ port, path }) {
  for (const host of ['127.0.0.1', '[::1]']) {
    try {
      const res = await fetch(`http://${host}:${port}${path}`, { signal: AbortSignal.timeout(1000) });
      if (res.status < 500) return true;
    } catch { /* nothing on this address */ }
  }
  return false;
}

// PIDs LISTENING on the port only — not clients connected to it (Vite proxies
// /api to 3173, so "every pid on :3173" would include the client).
function listeners(port) {
  try {
    if (isWin) {
      const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true });
      const pids = new Set();
      for (const line of out.split(/\r?\n/)) {
        const c = line.trim().split(/\s+/);
        if (c[0] === 'TCP' && c[3] === 'LISTENING' && c[1].endsWith(`:${port}`)) pids.add(Number(c[4]));
      }
      return [...pids].filter((p) => p > 0);
    }
    const out = execFileSync('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
    return out.split('\n').map(Number).filter((p) => p > 0);
  } catch {
    return []; // lsof exits 1 when nothing listens
  }
}

function kill(pids, force) {
  for (const pid of pids) {
    try {
      // Windows has no SIGTERM: kill the tree (the server's PTYs with it);
      // auto-resume then works from the live-pty.json heartbeat.
      if (isWin) execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
      else process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
    } catch { /* already gone */ }
  }
}

// SIGTERM first: the server records its live sessions for auto-resume on the
// way down. Up to 10 s, then SIGKILL.
async function stop(parts, log) {
  const busy = () => parts.filter((p) => listeners(p.port).length);
  const running = busy();
  if (!running.length) return;
  log(`stopping ${running.map((p) => `${p.name} (:${p.port})`).join(', ')}`);
  for (const p of running) kill(listeners(p.port), false);
  for (let i = 0; i < 100 && busy().length; i++) await sleep(100);
  for (const p of busy()) kill(listeners(p.port), true);
  for (let i = 0; i < 30 && busy().length; i++) await sleep(100);
}

function start(part) {
  const logFile = join(tmpdir(), `overlord-${part.name}.log`);
  const fd = openSync(logFile, 'a');
  const child = spawn(`npm run dev --workspace=${part.workspace}`, {
    cwd: ROOT,
    shell: true,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  return logFile;
}

// ── worker: stop, start, wait, write the result ─────────────────────────────
async function worker(serverOnly) {
  process.chdir(ROOT);
  const lines = [];
  const log = (s) => lines.push(s);
  const parts = serverOnly ? PARTS.filter((p) => p.name === 'server') : PARTS;

  await stop(parts, log);

  if (!existsSync(join(ROOT, 'node_modules'))) {
    log('node_modules missing, ran npm install');
    spawnSync('npm install', { cwd: ROOT, shell: true, stdio: 'ignore', windowsHide: true });
  }

  const logs = {};
  for (const p of PARTS) {
    if (parts.includes(p) || !(await isUp(p))) logs[p.name] = start(p);
    else log(`${p.name}: kept running on :${p.port}`);
  }

  const pending = PARTS.filter((p) => logs[p.name]);
  const deadline = Date.now() + TIMEOUT_MS;
  while (pending.length && Date.now() < deadline) {
    await sleep(1000);
    for (let i = pending.length - 1; i >= 0; i--) {
      if (await isUp(pending[i])) {
        log(`${pending[i].name}: up on :${pending[i].port}`);
        pending.splice(i, 1);
      }
    }
  }
  for (const p of pending) log(`${p.name}: FAILED, no answer on :${p.port} after ${TIMEOUT_MS / 1000}s; log ${logs[p.name]}`);
  log(`logs: ${Object.values(logs).join(' ')}`);
  log(pending.length ? 'result: fail' : 'result: ok');
  writeFileSync(RESULT, lines.join('\n') + '\n');
}

// ── launcher: hand the work to a worker outside this process tree ───────────
function launchWorker(serverOnly) {
  const args = [SCRIPT, '--worker', ...(serverOnly ? ['--server-only'] : [])];
  if (isWin) {
    // Created by the WMI service: not a descendant of the server, so killing
    // the server's tree cannot take the worker down with it.
    const cmdline = [process.execPath, ...args].map((a) => `"${a}"`).join(' ');
    execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:OVR_CMDLINE; CurrentDirectory = $env:OVR_CWD }; if ($r.ReturnValue -ne 0) { exit 1 }',
    ], { env: { ...process.env, OVR_CMDLINE: cmdline, OVR_CWD: ROOT }, stdio: 'ignore', windowsHide: true });
  } else {
    const fd = openSync(WORKER_LOG, 'a');
    spawn(process.execPath, args, { cwd: ROOT, detached: true, stdio: ['ignore', fd, fd] }).unref();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const serverOnly = argv.includes('--server-only');
  if (argv.includes('--worker')) {
    try {
      await worker(serverOnly);
    } catch (err) {
      writeFileSync(RESULT, `worker error: ${err?.stack ?? err}\nresult: fail\n`);
    }
    return;
  }
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log('Usage: node bin/ovr-start.mjs [--server-only]\nStops whatever listens on :3173 / :5173 and starts Overlord fresh.');
    return;
  }

  console.log(`Overlord in ${ROOT}`);
  rmSync(RESULT, { force: true });
  launchWorker(serverOnly);

  // If this terminal lives inside Overlord it dies about here. That is fine.
  const deadline = Date.now() + TIMEOUT_MS + 20_000;
  while (!existsSync(RESULT) && Date.now() < deadline) await sleep(300);
  if (!existsSync(RESULT)) {
    console.error(`No result after ${Math.round((TIMEOUT_MS + 20_000) / 1000)}s; see ${RESULT} and ${join(tmpdir(), 'overlord-server.log')}`);
    process.exit(1);
  }
  const result = readFileSync(RESULT, 'utf8');
  process.stdout.write(result.split('\n').map((l) => (l ? `  ${l}` : l)).join('\n'));
  if (!/result: ok/.test(result)) process.exit(1);
  console.log('\nOverlord: http://localhost:5173');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
