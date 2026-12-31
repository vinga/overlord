import type { SessionProvider } from '../types.js';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import chokidar, { FSWatcher } from 'chokidar';
import { isPidAlive } from './liveAtShutdownStore.js';
const QUERY_WORKER_CWD = path.join(os.homedir(), '.claude', 'overlord', 'query-worker');

export interface RawSession {
  pid: number;
  sessionId: string;
  provider?: SessionProvider; // 'claude' | 'codex' | 'aider'
  cwd: string;
  startedAt: number;
  kind?: string;
  name?: string;
  proposedName?: string;
  transcriptPath?: string;
}

/** True when the session's process started before the current OS boot, so it
 *  cannot still be running. `startedAt` is epoch ms; missing ⇒ false. */
export function startedBeforeBoot(raw: Pick<RawSession, 'startedAt'>, nowMs = Date.now(), uptimeSec = os.uptime()): boolean {
  if (typeof raw.startedAt !== 'number' || raw.startedAt <= 0) return false;
  return raw.startedAt < nowMs - uptimeSec * 1000;
}

/** Forget an unlinked pid file and return the sessionId to report as removed,
 *  or null when another pid file still carries that sessionId.
 *
 *  A killed claude leaves its `{pid}.json` behind; the `claude --resume` that
 *  replaces it writes its own file and then unlinks the stale one. Both files
 *  name the same sessionId, so reporting that unlink would close the session
 *  the new process has just taken over and drop its PTY link. */
export function takeRemovedSessionId(sessionIdByPath: Map<string, string>, filePath: string): string | null {
  const sessionId = sessionIdByPath.get(filePath);
  sessionIdByPath.delete(filePath);
  if (!sessionId) return null;
  for (const other of sessionIdByPath.values()) {
    if (other === sessionId) return null;
  }
  return sessionId;
}

export interface SessionSource {
  on(event: 'added', listener: (raw: RawSession) => void): this;
  on(event: 'changed', listener: (raw: RawSession) => void): this;
  on(event: 'removed', listener: (sessionId: string) => void): this;
}

export class SessionWatcher extends EventEmitter {
  private watcher: FSWatcher | null = null;
  private sessionsDir: string;
  private sessionIdByPath = new Map<string, string>();

  constructor() {
    super();
    this.sessionsDir = path.join(os.homedir(), '.claude', 'sessions');
  }

  start(): void {
    // Read all existing session files and emit 'added' for each.
    // Also purge orphan query-worker session files left by crashed/killed queries
    // from previous runs — they would otherwise linger forever since the process
    // that created them is gone.
    try {
      if (fs.existsSync(this.sessionsDir)) {
        const files = fs.readdirSync(this.sessionsDir);
        for (const file of files) {
          if (!file.endsWith('.json')) continue;
          const filePath = path.join(this.sessionsDir, file);
          if (this.isQueryWorkerFile(filePath)) {
            try { fs.unlinkSync(filePath); } catch { /* ignore */ }
            continue;
          }
          const data = this.readSession(filePath);
          // A pid file older than the OS boot, or whose process is gone (a
          // restart on Windows force-kills every PTY child), was left by a
          // killed claude that never got to unlink it. Emitting it would register a
          // live-looking session that hides the closed one from auto-resume
          // until ProcessChecker catches up — by then auto-resume has run.
          if (data && !startedBeforeBoot(data) && isPidAlive(data.pid)) {
            this.sessionIdByPath.set(filePath, data.sessionId);
            this.emit('added', data);
          }
        }
      }
    } catch {
      // ignore initial read errors
    }

    this.watcher = chokidar.watch(this.sessionsDir, {
      ignoreInitial: true,
      depth: 0,
    });

    this.watcher.on('add', (filePath: string) => {
      if (!filePath.endsWith('.json')) return;
      const data = this.readSession(filePath);
      if (data) {
        this.sessionIdByPath.set(filePath, data.sessionId);
        this.emit('added', data);
      }
    });

    this.watcher.on('change', (filePath: string) => {
      if (!filePath.endsWith('.json')) return;
      const data = this.readSession(filePath);
      if (data) {
        this.sessionIdByPath.set(filePath, data.sessionId);
        this.emit('changed', data);
      }
    });

    this.watcher.on('unlink', (filePath: string) => {
      if (!filePath.endsWith('.json')) return;
      const sessionId = takeRemovedSessionId(this.sessionIdByPath, filePath);
      if (sessionId) {
        this.emit('removed', sessionId);
      }
    });
  }

  stop(): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }

  private isQueryWorkerFile(filePath: string): boolean {
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      const data = JSON.parse(content) as { cwd?: string };
      if (!data.cwd) return false;
      return path.normalize(data.cwd) === path.normalize(QUERY_WORKER_CWD);
    } catch {
      return false;
    }
  }

  private readSession(filePath: string): RawSession | null {
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      const data = JSON.parse(content) as RawSession;

      // Preserve provider when present (supports 'aider' sessions).
      // Default to 'claude' to maintain back-compat with older emitters that omit provider.
      const provider: SessionProvider = (data.provider ?? 'claude') as SessionProvider;

      // Query-worker sessions are internal overlord infrastructure — never expose
      // them to state/UI. claudeQuery.ts unlinks the file on process exit.
      if (data.cwd && path.normalize(data.cwd) === path.normalize(QUERY_WORKER_CWD)) {
        return null;
      }
      return { ...data, provider };
    } catch {
      return null;
    }
  }
}
