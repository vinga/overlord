import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { killProcessTree } from './processTree.js';
import { ensureFolderTrusted, isAutoTrustEnabled } from './folderTrust.js';
import { withLazyMcpConfig } from './lazyMcp.js';
import { applyClaudeAuth, type ClaudeAuthMode } from './claudeAuth.js';
import { sessionStore } from '../session/sessionStore.js';
import { withOvrBinOnPath } from './ovrBinPath.js';
import { globalSettingsStore } from '../session/globalSettingsStore.js';
import { isSharedAgentConfigEnabled, prepareFolderForProvider } from '../session/sharedAgentConfig.js';
import { ptyLaunchSpec, resolveExecutable, resolveProviderBinary } from './providerAvailability.js';

/** Before a Codex/Antigravity spawn: share the folder's CLAUDE.md and .claude/skills. Best-effort. */
export function prepareSharedAgentFolder(cwd: string, executable: string | undefined): void {
  prepareFolderForProvider(cwd, executable, isSharedAgentConfigEnabled(globalSettingsStore.get().sharedAgentConfig));
}

let pty: typeof import('node-pty') | null = null;
try {
  const mod = await import('node-pty');
  pty = mod;
} catch (err) {
  console.warn('[PtyManager] node-pty not available:', (err as Error).message);
}

// The claude executable: resolved by providerAvailability (cached), with the
// usual install location as fallback so a spawn still names a concrete file.
function claudeBin(): string {
  const found = resolveProviderBinary('claude');
  if (found) return found.replace(/\\/g, '/');
  const home = os.homedir().replace(/\\/g, '/');
  return process.platform === 'win32' ? `${home}/.local/bin/claude.exe` : `${home}/.local/bin/claude`;
}

// Env vars that mark a process as a CHILD of an existing Claude Code session.
// When the Overlord server is launched (or restarted) from inside a Claude
// session — e.g. via the agent's Bash tool — it inherits these. Spreading
// process.env verbatim into a spawned claude makes that claude run as a
// non-persisting child session: it writes NO transcript and NO {pid}.json, so
// Overlord (transcript-driven) gets zero signal — the PTY shows live work while
// the Conversation tab stays frozen / the worker never links. Strip them so each
// spawn is a real top-level session. See project_spawn_env_poison.
const PARENT_SESSION_ENV_VARS = [
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS',
  'AI_AGENT',
  'CLAUDE_EFFORT',
];

function sanitizedSpawnEnv(ptyId: string): Record<string, string> {
  const env = { ...process.env, TERM: 'xterm-color' } as Record<string, string>;
  for (const key of PARENT_SESSION_ENV_VARS) delete env[key];
  // Lets tools inside the session (bin/ovr-watch) report to Overlord without a
  // provider-specific lookup — the only identity a Codex session can see.
  env.OVERLORD_PTY_ID = ptyId;
  env.OVERLORD_URL = `http://localhost:${Number(process.env.OVERLORD_PORT) || 3173}`;
  delete env.OVERLORD_OVR_ID;
  delete env.OVERLORD_ANTHROPIC_API_KEY;
  return withOvrBinOnPath(env);
}

// `claude --resume` restores the transcript's last permission mode, which beats
// `permissions.defaultMode` — a session once toggled to acceptEdits resumes there
// forever, and bypassPermissions then drops out of the Shift+Tab cycle entirely.
// Re-assert the user's configured default on every resume spawn.
export function withDefaultPermissionMode(args: string[]): string[] {
  if (!args.includes('--resume')) return args;
  if (args.some(a => a === '--permission-mode' || a === '--dangerously-skip-permissions')) return args;
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8'));
    const mode = settings?.permissions?.defaultMode;
    if (typeof mode === 'string' && mode) return [...args, '--permission-mode', mode];
  } catch { /* no settings — keep claude's own resume behavior */ }
  return args;
}

export class PtyManager extends EventEmitter {
  private sessions = new Map<string, import('node-pty').IPty>();

  spawn(sessionId: string, cwd: string, cols: number, rows: number, args: string[] = [], executable?: string, _retryCount = 0, authMode?: ClaudeAuthMode): void {
    if (!pty) {
      this.emit('error', sessionId, 'node-pty is not available on this system');
      return;
    }
    const MAX_RETRIES = 4;
    const spawnedAt = Date.now();
    const bin = executable === undefined ? claudeBin() : resolveExecutable(executable);
    const resumeIndex = args.indexOf('--resume');
    const effectiveAuthMode = authMode ?? (resumeIndex >= 0
      ? sessionStore.getBySessionId(args[resumeIndex + 1])?.claudeAuthMode : undefined);
    // Raw shells don't retry on quick exit — user may deliberately type `exit`.
    const allowRetry = executable === undefined;
    if (executable === undefined && _retryCount === 0 && isAutoTrustEnabled()) {
      try {
        if (ensureFolderTrusted(cwd)) console.log('[PtyManager] auto-trusted folder:', cwd);
      } catch (err) {
        console.warn('[PtyManager] auto-trust failed:', (err as Error).message);
      }
    }
    if (_retryCount === 0) prepareSharedAgentFolder(cwd, executable);
    const launch = ptyLaunchSpec(bin, executable === undefined ? withLazyMcpConfig(withDefaultPermissionMode(args)) : args);
    const ptyProcess = pty.spawn(launch.file, launch.args, {
      name: 'xterm-color',
      cols,
      rows,
      cwd,
      env: executable === undefined ? applyClaudeAuth(sanitizedSpawnEnv(sessionId), effectiveAuthMode) : sanitizedSpawnEnv(sessionId),
    });
    this.sessions.set(sessionId, ptyProcess);
    this.emit('size', sessionId, cols, rows); // before any output: the screen grid starts at this size
    this.emit('pid-ready', sessionId, ptyProcess.pid);
    let lastOutput = '';
    ptyProcess.onData((data) => {
      lastOutput = (lastOutput + data).slice(-500); // keep last 500 chars
      // Displaced by a newer spawn under the same id: its frames would
      // interleave with the live TUI's and make the terminal flicker.
      if (this.sessions.get(sessionId) !== ptyProcess) return;
      this.emit('output', sessionId, data);
    });
    ptyProcess.onExit(({ exitCode }) => {
      // A newer spawn under the same id owns the entry now — a displaced
      // process exiting must not unlink (or report as exited) the live one.
      if (this.sessions.get(sessionId) !== ptyProcess) return;
      this.sessions.delete(sessionId);
      const aliveMs = Date.now() - spawnedAt;
      // If PTY died within 3s, likely a ConPTY AttachConsole race — retry
      if (allowRetry && aliveMs < 3000 && _retryCount < MAX_RETRIES) {
        console.warn(`[PtyManager] PTY ${sessionId.slice(0, 12)} exited after ${aliveMs}ms (code ${exitCode}), retrying (${_retryCount + 1}/${MAX_RETRIES})...\n  lastOutput: ${JSON.stringify(lastOutput.trim().slice(-200))}`);
        setTimeout(() => this.spawn(sessionId, cwd, cols, rows, args, executable, _retryCount + 1, effectiveAuthMode), 500 * (_retryCount + 1));
        return;
      }
      this.emit('exit', sessionId, exitCode ?? 0);
    });
  }

  write(sessionId: string, data: string): boolean {
    const p = this.sessions.get(sessionId);
    if (!p) return false;
    p.write(data);
    return true;
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const p = this.sessions.get(sessionId);
    if (!p) return;
    // ConPTY repaints the whole screen even when the size stays the same (a
    // POSIX pty sends no SIGWINCH then), and clients re-send their size often.
    if (p.cols !== cols || p.rows !== rows) p.resize(cols, rows);
    this.emit('size', sessionId, cols, rows);
  }

  kill(sessionId: string): void {
    const proc = this.sessions.get(sessionId);
    if (!proc) return;
    // node-pty's kill signals the pty leader only; MCP servers spawned by Claude
    // (claude → `npm exec <pkg>` → <pkg> → node) survive as orphans. Sweep the
    // subtree first, while the ppid links still point at this pid.
    const pid = proc.pid;
    if (pid) killProcessTree(pid);
    proc.kill();
    this.sessions.delete(sessionId);
  }

  getPid(sessionId: string): number | undefined {
    return this.sessions.get(sessionId)?.pid;
  }

  /**
   * Find the ptySessionId (marker) of a live PTY by OS pid. Used to recognize a
   * fork/clear that reuses the same PTY process under a new Claude sessionId
   * (e.g. `--fork-session` clones). Linear scan over the small live-PTY map.
   */
  findByPid(pid: number): string | undefined {
    for (const [sessionId, proc] of this.sessions) {
      if (proc.pid === pid) return sessionId;
    }
    return undefined;
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** Gracefully kill all PTY sessions (used during server shutdown). */
  killAll(): void {
    for (const [id, proc] of this.sessions) {
      try { proc.kill(); } catch { /* ignore */ }
      this.sessions.delete(id);
    }
  }
}
