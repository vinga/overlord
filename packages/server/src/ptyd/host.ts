import * as fs from 'fs';
import * as net from 'net';
import { PtyManager } from '../pty/ptyManager.js';
import { globalSettingsStore } from '../session/globalSettingsStore.js';
import type { ClaudeAuthMode } from '../pty/claudeAuth.js';
import {
  HOST_BUFFER_MAX, codeVersion, onMessages, send, socketPath,
  type FromHost, type HostPty, type ToHost,
} from './protocol.js';

/**
 * PTY host: owns the embedded sessions' terminals so the Overlord server can
 * restart without ending them. One server connects at a time; a newer
 * connection replaces the old one. Started detached by RemotePtyManager.
 */

const VERSION = codeVersion();
const manager = new PtyManager();
const ptys = new Map<string, HostPty>();
let client: net.Socket | null = null;

function emit(msg: FromHost): void {
  if (client) send(client, msg);
}

manager.on('pid-ready', (id: string, pid: number) => {
  const p = ptys.get(id);
  if (p) p.pid = pid;
  emit({ t: 'pid', id, pid });
});
manager.on('output', (id: string, data: string) => {
  const p = ptys.get(id);
  if (p) {
    p.buffer += data;
    if (p.buffer.length > HOST_BUFFER_MAX) p.buffer = p.buffer.slice(-HOST_BUFFER_MAX);
  }
  emit({ t: 'output', id, data });
});
manager.on('exit', (id: string, code: number) => {
  ptys.delete(id);
  emit({ t: 'exit', id, code });
});
manager.on('error', (id: string, message: string) => emit({ t: 'error', id, message }));

function handle(msg: ToHost): void {
  switch (msg.t) {
    case 'spawn':
      // Settings (lazy MCP, auto-trust) may have changed since the host started.
      globalSettingsStore.load();
      ptys.set(msg.id, { id: msg.id, pid: 0, cols: msg.cols, rows: msg.rows, buffer: '' });
      try {
        manager.spawn(msg.id, msg.cwd, msg.cols, msg.rows, msg.args, msg.executable, 0, msg.authMode as ClaudeAuthMode | undefined);
      } catch (err) {
        ptys.delete(msg.id);
        emit({ t: 'error', id: msg.id, message: (err as Error).message });
        emit({ t: 'exit', id: msg.id, code: 1 });
      }
      break;
    case 'write':
      manager.write(msg.id, msg.data);
      break;
    case 'resize': {
      manager.resize(msg.id, msg.cols, msg.rows);
      const p = ptys.get(msg.id);
      if (p) { p.cols = msg.cols; p.rows = msg.rows; }
      break;
    }
    case 'kill':
      manager.kill(msg.id);
      ptys.delete(msg.id);
      break;
    case 'owner': {
      const p = ptys.get(msg.id);
      if (p) p.ovrId = msg.ovrId;
      break;
    }
    case 'stop':
      console.log('[ptyd] stop requested — ending every session');
      manager.killAll();
      ptys.clear();
      exit();
      break;
    case 'hello':
      if (msg.version !== VERSION) console.log(`[ptyd] server runs code ${msg.version}, host ${VERSION}`);
      break;
  }
}

const server = net.createServer((sock) => {
  if (client) {
    console.log('[ptyd] a newer server connected — dropping the old connection');
    client.destroy();
  }
  client = sock;
  send(sock, { t: 'hello', version: VERSION, pid: process.pid, ptys: [...ptys.values()] });
  onMessages<ToHost>(sock, handle);
  sock.on('close', () => { if (client === sock) client = null; });
  sock.on('error', () => { /* close follows */ });
});

function exit(): void {
  try { server.close(); } catch { /* closing */ }
  try { fs.unlinkSync(socketPath()); } catch { /* gone */ }
  process.exit(0);
}

// A stale socket file from a host that died would make listen() fail.
try { fs.unlinkSync(socketPath()); } catch { /* none */ }
server.listen(socketPath(), () => {
  try { fs.chmodSync(socketPath(), 0o600); } catch { /* best effort */ }
  console.log(`[ptyd] pid ${process.pid} listening on ${socketPath()} (code ${VERSION})`);
});

// The sessions are the point: a stray SIGTERM/SIGHUP (closed terminal, server
// stop) must not end them. Only an explicit `stop` does.
process.on('SIGHUP', () => { /* ignore */ });
process.on('SIGTERM', () => { console.log('[ptyd] SIGTERM ignored — send `stop` to end the sessions'); });
process.on('SIGINT', () => { /* ignore */ });
process.on('uncaughtException', (err) => { console.error('[ptyd] uncaught:', err); });
