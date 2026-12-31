import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import type { Socket } from 'net';

/**
 * PTY host ("ptyd") wire protocol: one JSON object per line over a unix socket
 * (a named pipe on Windows).
 * The host owns the sessions' terminals so a server restart does not end them
 * (see docs/session-lifecycle.md, "PTY host").
 */

export interface HostPty {
  id: string;
  pid: number;
  cols: number;
  rows: number;
  /** ovrId the server mapped this PTY to; restored on reconnect. */
  ovrId?: string;
  /** Tail of the output, replayed into the server's screen grid on adopt. */
  buffer: string;
}

export type ToHost =
  /** Windows: must come first, the host says nothing before it. */
  | { t: 'auth'; key: string }
  | { t: 'hello'; version: string }
  | { t: 'spawn'; id: string; cwd: string; cols: number; rows: number; args: string[]; executable?: string; authMode?: string }
  | { t: 'write'; id: string; data: string }
  | { t: 'resize'; id: string; cols: number; rows: number }
  | { t: 'kill'; id: string }
  | { t: 'owner'; id: string; ovrId: string }
  /** End every session and exit the host. */
  | { t: 'stop' };

export type FromHost =
  | { t: 'hello'; version: string; pid: number; ptys: HostPty[] }
  | { t: 'output'; id: string; data: string }
  | { t: 'exit'; id: string; code: number }
  | { t: 'error'; id: string; message: string }
  | { t: 'pid'; id: string; pid: number };

/** Output kept per PTY for replay after a server restart. */
export const HOST_BUFFER_MAX = 512 * 1024;

const WINDOWS = process.platform === 'win32';

export function overlordDir(): string {
  // Windows: HOME is there only when started from Git Bash; the address below
  // must not depend on that.
  const home = (WINDOWS ? process.env.USERPROFILE : process.env.HOME) ?? os.homedir();
  return path.join(home, '.claude', 'overlord');
}
export function socketPath(): string {
  if (process.env.OVERLORD_PTYD_SOCKET) return process.env.OVERLORD_PTYD_SOCKET;
  if (!WINDOWS) return path.join(overlordDir(), 'ptyd.sock');
  // Pipe names are machine-wide: one per user profile.
  const id = crypto.createHash('sha1').update(path.resolve(overlordDir()).toLowerCase()).digest('hex').slice(0, 12);
  return `\\\\.\\pipe\\overlord-ptyd-${id}`;
}
export function hostLogPath(): string {
  return WINDOWS ? path.join(os.tmpdir(), 'overlord-ptyd.log') : '/tmp/overlord-ptyd.log';
}

/** Windows: secret both sides read from the user's profile. A pipe has no file
 *  mode to keep other accounts out. Null elsewhere: the socket file is 0600. */
export function pipeKey(): string | null {
  if (!WINDOWS) return null;
  const file = path.join(overlordDir(), 'ptyd.key');
  try {
    fs.mkdirSync(overlordDir(), { recursive: true });
    fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  return fs.readFileSync(file, 'utf8').trim();
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const entry = (name: string): string => {
  const ts = path.join(HERE, `${name}.ts`);
  return fs.existsSync(ts) ? ts : path.join(HERE, `${name}.js`);
};
/** The host's entry file (run with the server's own node + tsx flags). */
export const hostEntry = (): string => entry('host');
/** Its entry on Windows, see hostMain.ts. */
export const hostMainEntry = (): string => entry('hostMain');

/** Hash of the code the host runs. A server newer than its host says so in
 *  Settings: only a host restart (which ends the sessions) picks it up. */
export function codeVersion(): string {
  const h = crypto.createHash('sha1');
  for (const f of [path.join(HERE, 'host'), path.join(HERE, 'protocol'), path.join(HERE, '..', 'pty', 'ptyManager')]) {
    for (const ext of ['.ts', '.js']) {
      try { h.update(fs.readFileSync(f + ext)); break; } catch { /* other ext */ }
    }
  }
  return h.digest('hex').slice(0, 12);
}

/** Write one message. */
export function send(sock: Socket, msg: ToHost | FromHost): void {
  if (!sock.destroyed) sock.write(JSON.stringify(msg) + '\n');
}

/** Split a byte stream into JSON messages. */
export function onMessages<T>(sock: Socket, handle: (msg: T) => void): void {
  let carry = '';
  sock.setEncoding('utf8');
  sock.on('data', (chunk: string) => {
    carry += chunk;
    let nl = carry.indexOf('\n');
    while (nl !== -1) {
      const line = carry.slice(0, nl);
      carry = carry.slice(nl + 1);
      if (line) {
        try { handle(JSON.parse(line) as T); } catch { /* malformed line: skip */ }
      }
      nl = carry.indexOf('\n');
    }
  });
}
