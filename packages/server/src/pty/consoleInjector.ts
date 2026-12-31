import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { createInterface } from 'readline';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const SCRIPT = path.join(__dirname, '..', '..', 'inject.ps1');

// ── Persistent PowerShell daemon ──────────────────────────────────────────────

let proc: ChildProcessWithoutNullStreams | null = null;
let ready = false;

// Pending requests: resolve/reject keyed by insertion order (FIFO)
const pending: Array<{ resolve: (val?: string | null) => void; reject: (e: Error) => void; type: 'inject' | 'read' }> = [];

// The daemon answers strictly in FIFO order, so one command that never returns
// (a pipe write that blocks, a hung AttachConsole) would stall every command
// queued behind it — typed text silently lost. Every command gets a deadline;
// on a miss the daemon is killed (rejecting everything pending) and the next
// call starts a fresh one.
const INJECT_TIMEOUT_MS = 10_000;

function restartDaemon(reason: string): void {
  const p = proc;
  if (!p) return;
  console.warn(`[injector] restarting daemon: ${reason}`);
  // Detach first so the next call spawns a new daemon even before 'close' fires.
  proc = null;
  ready = false;
  for (const req of pending.splice(0)) req.reject(new Error(`Injector restarted: ${reason}`));
  try { p.kill(); } catch { /* already gone */ }
}

function sendCommand(
  cmd: Record<string, unknown>,
  type: 'inject' | 'read',
  timeoutMs: number,
): Promise<string | null> {
  return new Promise<string | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      restartDaemon(`${type} timed out after ${timeoutMs} ms (pid ${String(cmd.pid)})`);
    }, timeoutMs);
    pending.push({
      resolve: (val) => { clearTimeout(timer); resolve(val ?? null); },
      reject: (e) => { clearTimeout(timer); reject(e); },
      type,
    });
    proc!.stdin.write(JSON.stringify(cmd) + '\n');
  });
}

function startDaemon(): void {
  const self = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', SCRIPT,
  ], { stdio: ['pipe', 'pipe', 'pipe'] });
  proc = self;

  const rl = createInterface({ input: self.stdout });

  rl.on('line', (line) => {
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(line) as Record<string, unknown>; }
    catch {
      // An answer that does not parse is still an answer: dropping it left its
      // request waiting for the deadline, which then killed everything queued.
      if (proc === self && line.startsWith('{')) {
        pending.shift()?.reject(new Error('Injector sent an unreadable answer'));
      }
      return;
    }

    if (proc !== self) return; // a replaced daemon's late output

    if (msg.ready) {
      ready = true;
      return;
    }

    const req = pending.shift();
    if (!req) return;

    if (msg.ok) {
      if (req.type === 'read') {
        req.resolve(typeof msg.text === 'string' ? msg.text : null);
      } else {
        req.resolve();
      }
    } else {
      req.reject(new Error(`Injection failed: ${String(msg.error ?? 'unknown')}`));
    }
  });

  self.on('close', () => {
    if (proc !== self) return;
    ready = false;
    proc = null;
    for (const req of pending.splice(0)) {
      req.reject(new Error('Injector process exited unexpectedly'));
    }
  });

  self.on('error', (err) => {
    if (proc !== self) return;
    ready = false;
    proc = null;
    for (const req of pending.splice(0)) {
      req.reject(new Error(`Failed to start injector: ${err.message}`));
    }
  });

  self.stderr.on('data', (d: Buffer) => {
    console.warn('[injector stderr]', d.toString().trim());
  });
}

function ensureDaemon(): Promise<void> {
  if (proc && ready) return Promise.resolve();
  if (!proc) startDaemon();

  return new Promise((resolve, reject) => {
    const check = setInterval(() => {
      if (ready) { clearInterval(check); resolve(); }
      else if (!proc) { clearInterval(check); reject(new Error('Injector failed to start')); }
    }, 50);
    setTimeout(() => { clearInterval(check); reject(new Error('Injector startup timed out')); }, 15_000);
  });
}

// ── Public API: Injection (high priority, goes directly to daemon) ───────────

export async function injectText(pid: number, text: string, extraEnter = false, raw = false): Promise<void> {
  if (process.platform !== 'win32') {
    throw new Error('Text injection via ConPTY is only supported on Windows. Use the macOS Terminal.app injector instead.');
  }
  await ensureDaemon();

  await sendCommand({ pid, text, extraEnter, raw }, 'inject', INJECT_TIMEOUT_MS);
}

export async function approvePermission(pid: number, text: string): Promise<void> {
  if (process.platform !== 'win32') return;
  await ensureDaemon();
  await sendCommand({ action: 'consoleInput', pid, text }, 'inject', INJECT_TIMEOUT_MS);
}

// ── Screen reading: serialized with cache ────────────────────────────────────

// Cache per-PID results to avoid redundant reads
const screenCache = new Map<number, { text: string | null; timestamp: number }>();
const SCREEN_CACHE_TTL = 5000;

// Serialized read queue — only one read in the daemon at a time
let readBusy = false;
const readQueue: Array<{ pid: number; resolve: (text: string | null) => void }> = [];

export function readScreen(pid: number): Promise<string | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);

  // Return cached result if fresh enough
  const cached = screenCache.get(pid);
  if (cached && Date.now() - cached.timestamp < SCREEN_CACHE_TTL) {
    return Promise.resolve(cached.text);
  }

  // Check if this PID is already queued — piggyback
  const existing = readQueue.find(r => r.pid === pid);
  if (existing) {
    return new Promise<string | null>((resolve) => {
      const origResolve = existing.resolve;
      existing.resolve = (text) => { origResolve(text); resolve(text); };
    });
  }

  return new Promise<string | null>((resolve) => {
    readQueue.push({ pid, resolve });
    drainReadQueue();
  });
}

function drainReadQueue(): void {
  if (readBusy || readQueue.length === 0) return;

  // Start daemon if needed
  if (!proc || !ready) {
    ensureDaemon().then(() => drainReadQueue()).catch(() => {
      // Daemon failed — resolve all queued reads with null
      for (const r of readQueue.splice(0)) r.resolve(null);
    });
    return;
  }

  readBusy = true;
  const { pid, resolve } = readQueue.shift()!;

  // A read stuck behind a hung command restarts the daemon (sendCommand)
  // instead of leaving its entry in the FIFO to swallow the next answer.
  sendCommand({ action: 'read', pid, lines: 25 }, 'read', 5_000)
    .catch(() => null)
    .then((text) => {
      screenCache.set(pid, { text, timestamp: Date.now() });
      readBusy = false;
      resolve(text);
      drainReadQueue();
    });
}
