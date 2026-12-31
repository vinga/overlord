import * as fs from 'fs';
import * as net from 'net';
import { spawn as spawnProcess } from 'child_process';
import { PtyManager, prepareSharedAgentFolder } from '../pty/ptyManager.js';
import type { ClaudeAuthMode } from '../pty/claudeAuth.js';
import { sessionStore } from '../session/sessionStore.js';
import {
  codeVersion, hostEntry, hostLogPath, onMessages, pipeKey, send, socketPath,
  type FromHost, type HostPty, type ToHost,
} from './protocol.js';
import { startWindowsHost } from './windowsHost.js';

const WINDOWS = process.platform === 'win32';
/** How long a started host gets to answer. */
const START_WAIT_MS = WINDOWS ? 20_000 : 5_000;

/** Connect and, on Windows, show the key. */
function dial(): net.Socket {
  const key = pipeKey();
  const sock = net.connect(socketPath());
  if (key !== null) sock.once('connect', () => send(sock, { t: 'auth', key }));
  return sock;
}

/**
 * PtyManager whose terminals live in the PTY host (ptyd), not in this process.
 * Same surface and events as PtyManager, so the rest of the server does not
 * know the difference — except boot, which adopts the PTYs the host already
 * runs (`adopted`), and shutdown, which leaves them running.
 */
export class RemotePtyManager extends PtyManager {
  private sock: net.Socket | null = null;
  private closing = false;
  private live = new Map<string, { pid: number }>();
  /** ptyId → ovrId, set before or after the spawn (callers map first). */
  private owners = new Map<string, string>();
  /** PTYs the host was already running when this server connected. */
  adopted: HostPty[] = [];
  hostVersion = '';
  hostPid = 0;
  readonly version = codeVersion();

  /** Connect to the host, starting it if needed. Resolves after its hello. */
  static async connect(): Promise<RemotePtyManager> {
    const m = new RemotePtyManager();
    try {
      await m.open();
    } catch {
      const envFile = await startHost();
      let lastErr: unknown;
      const end = Date.now() + START_WAIT_MS;
      try {
        while (Date.now() < end) {
          await new Promise(r => setTimeout(r, 100));
          try { await m.open(); return m; } catch (err) { lastErr = err; }
        }
      } finally {
        // The host deletes it on start; this is for one that never got there.
        if (envFile) fs.rmSync(envFile, { force: true });
      }
      throw new Error(`PTY host did not start: ${(lastErr as Error)?.message ?? 'unknown'} (log: ${hostLogPath()})`);
    }
    return m;
  }

  private open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = dial();
      let settled = false;
      const fail = (err: Error) => { if (!settled) { settled = true; reject(err); } };
      sock.on('error', fail);
      sock.once('close', () => fail(new Error('the PTY host closed the connection')));
      onMessages<FromHost>(sock, (msg) => {
        if (msg.t === 'hello' && !settled) {
          settled = true;
          this.sock = sock;
          this.hostVersion = msg.version;
          this.hostPid = msg.pid;
          this.adopted = msg.ptys;
          for (const p of msg.ptys) this.live.set(p.id, { pid: p.pid });
          send(sock, { t: 'hello', version: this.version });
          sock.on('close', () => this.onLost());
          resolve();
          return;
        }
        this.onHost(msg);
      });
    });
  }

  private onHost(msg: FromHost): void {
    switch (msg.t) {
      case 'output': this.emit('output', msg.id, msg.data); break;
      case 'pid': {
        const p = this.live.get(msg.id);
        if (p) p.pid = msg.pid;
        this.emit('pid-ready', msg.id, msg.pid);
        break;
      }
      case 'exit':
        this.live.delete(msg.id);
        this.owners.delete(msg.id);
        this.emit('exit', msg.id, msg.code);
        break;
      case 'error': this.emit('error', msg.id, msg.message); break;
      default: break;
    }
  }

  /** The host went away (crashed or stopped): its sessions are gone too. */
  private onLost(): void {
    this.sock = null;
    if (this.closing) return;
    console.warn('[ptyd] connection to the PTY host lost — its sessions have ended');
    this.emit('host-lost'); // before the exits: the live set is still known
    for (const id of [...this.live.keys()]) {
      this.live.delete(id);
      this.emit('exit', id, 1);
    }
  }

  private tell(msg: ToHost): boolean {
    if (!this.sock) return false;
    send(this.sock, msg);
    return true;
  }

  get connected(): boolean { return this.sock !== null; }

  override spawn(sessionId: string, cwd: string, cols: number, rows: number, args: string[] = [], executable?: string, _retryCount = 0, authMode?: ClaudeAuthMode): void {
    if (!this.sock) {
      this.emit('error', sessionId, 'The PTY host has stopped. Restart the Overlord server to start it again.');
      return;
    }
    // Resolved here: the host has no session store.
    const resumeIndex = args.indexOf('--resume');
    const effective = authMode ?? (resumeIndex >= 0 ? sessionStore.getBySessionId(args[resumeIndex + 1])?.claudeAuthMode : undefined);
    if (_retryCount === 0) prepareSharedAgentFolder(cwd, executable);
    this.live.set(sessionId, { pid: 0 });
    this.emit('size', sessionId, cols, rows);
    this.tell({ t: 'spawn', id: sessionId, cwd, cols, rows, args, executable, authMode: effective });
    const owner = this.owners.get(sessionId);
    if (owner) this.tell({ t: 'owner', id: sessionId, ovrId: owner });
  }

  override write(sessionId: string, data: string): boolean {
    if (!this.live.has(sessionId)) return false;
    return this.tell({ t: 'write', id: sessionId, data });
  }

  override resize(sessionId: string, cols: number, rows: number): void {
    if (!this.live.has(sessionId)) return;
    this.tell({ t: 'resize', id: sessionId, cols, rows });
    this.emit('size', sessionId, cols, rows);
  }

  override kill(sessionId: string): void {
    if (!this.live.has(sessionId)) return;
    this.live.delete(sessionId);
    this.tell({ t: 'kill', id: sessionId });
  }

  override getPid(sessionId: string): number | undefined {
    const pid = this.live.get(sessionId)?.pid;
    return pid || undefined;
  }

  override findByPid(pid: number): string | undefined {
    for (const [id, p] of this.live) if (p.pid === pid) return id;
    return undefined;
  }

  override has(sessionId: string): boolean {
    return this.live.has(sessionId);
  }

  /** Server shutdown: the sessions stay with the host. */
  override killAll(): void { /* deliberately empty */ }

  /** Record which ovrId a PTY belongs to, so a restarted server can map it back. */
  setOwner(ptyId: string, ovrId: string): void {
    this.owners.set(ptyId, ovrId);
    if (this.live.has(ptyId)) this.tell({ t: 'owner', id: ptyId, ovrId });
  }

  /** Drop the connection, leaving the host and its sessions running. */
  disconnect(): void {
    this.closing = true;
    this.sock?.destroy();
    this.sock = null;
  }

  /** End every session and the host itself. */
  stopHost(): void {
    this.tell({ t: 'stop' });
  }
}

/** Start the host detached, with this server's node and tsx flags. Windows:
 *  returns the environment file to clean up. */
async function startHost(): Promise<string | undefined> {
  const log = fs.openSync(hostLogPath(), 'a');
  fs.writeSync(log, `==== ptyd start ${new Date().toISOString()} ====\n`);
  const env = { ...process.env };
  // A server started inside a Claude session must not pass its markers on.
  delete env.CLAUDE_CODE_CHILD_SESSION; delete env.CLAUDECODE; delete env.CLAUDE_CODE_ENTRYPOINT;
  if (WINDOWS) {
    fs.closeSync(log);
    const { pid, envFile } = await startWindowsHost(env, hostLogPath());
    console.log(`[ptyd] started PTY host pid ${pid}`);
    return envFile;
  }
  const child = spawnProcess(process.execPath, [...process.execArgv, hostEntry()], {
    detached: true,
    stdio: ['ignore', log, log],
    env,
    cwd: process.cwd(),
  });
  child.unref();
  fs.closeSync(log);
  console.log(`[ptyd] started PTY host pid ${child.pid}`);
  return undefined;
}

/** Setting off but a host is still running (it was on before): end it, so its
 *  sessions do not run on unseen. Auto-resume brings them back in-process. */
export async function stopStrayHost(): Promise<boolean> {
  // Windows: no file to look for, the connection attempt fails at once instead.
  if (!WINDOWS && !fs.existsSync(socketPath())) return false;
  return new Promise((resolve) => {
    const sock = dial();
    let stopping = false;
    sock.on('error', () => resolve(stopping));
    sock.once('close', () => resolve(stopping));
    onMessages<FromHost>(sock, (msg) => {
      if (msg.t !== 'hello') return;
      stopping = true;
      send(sock, { t: 'stop' });
      // Windows: wait for the sessions' processes to be gone (the host exits
      // then), or the resume that follows takes them for live ones.
      setTimeout(() => { sock.destroy(); resolve(true); }, WINDOWS ? 20_000 : 300).unref();
    });
  });
}
