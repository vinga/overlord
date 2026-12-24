import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import type { StateManager } from './stateManager.js';

/**
 * Google Antigravity CLI (`agy`) as a managed provider. Overlord runs its TUI
 * in a PTY and reads the jsonl transcript it keeps per conversation:
 *
 *   ~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl
 *
 * The conversation id comes from the process, never from the cwd: the agy
 * process holds `~/.gemini/antigravity-cli/presence/<conversationId>.lock`
 * open for as long as the conversation runs.
 */

/** On Windows, `agy` as an absolute path: the server's PATH can predate the
 *  install, which puts it under LOCALAPPDATA. Elsewhere the bare name. */
export function resolveAgyBin(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform !== 'win32') return 'agy';
  const dirs = (env.PATH ?? env.Path ?? '').split(';').filter(Boolean);
  if (env.LOCALAPPDATA) dirs.push(path.win32.join(env.LOCALAPPDATA, 'agy', 'bin'));
  for (const dir of dirs) {
    for (const ext of ['.exe', '.cmd']) {
      const candidate = path.join(dir, 'agy' + ext);
      try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* keep looking */ }
    }
  }
  return 'agy';
}

// Spawns pass the bare name 'agy'; PtyManager resolves it (providerAvailability).
/** Gemini 4 Argon, as `agy models` names it. */
export const ANTIGRAVITY_DEFAULT_MODEL = 'gemini-pro-orchestrator-argon';
/** Same stance as Codex: sessions Overlord launches do not stop for approvals. */
const AGY_FULL_ACCESS_FLAG = '--dangerously-skip-permissions';

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function antigravityRoot(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

export function antigravityTranscriptPath(conversationId: string): string {
  return path.join(antigravityRoot(), 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

/** Path test used by the transcript reader to pick the parser. */
export function isAntigravityTranscriptPath(filePath: string): boolean {
  return /[\\/]\.gemini[\\/]antigravity-cli[\\/]brain[\\/]/.test(filePath);
}

/**
 * Windows has no `lsof` to see which presence lock a process holds (and the
 * lock files stay after exit), so each PTY gets its own agy log, keyed by the
 * PTY id: the log names the conversation the process runs.
 */
export function antigravityLogFile(ptyId: string): string {
  return path.join(antigravityRoot(), 'log', `overlord-${ptyId.replace(/[^\w.-]/g, '_')}.log`);
}

export function buildAntigravitySpawnArgs(ptyId?: string, platform: NodeJS.Platform = process.platform): string[] {
  const args = ['--model', ANTIGRAVITY_DEFAULT_MODEL, AGY_FULL_ACCESS_FLAG];
  if (ptyId && platform === 'win32') args.push('--log-file', antigravityLogFile(ptyId));
  return args;
}

/** Resume a specific conversation; `--continue` (newest one) only as a fallback. */
export function buildAntigravityResumeArgs(conversationId?: string, ptyId?: string, platform: NodeJS.Platform = process.platform): string[] {
  const target = conversationId && CONVERSATION_ID.test(conversationId)
    ? ['--conversation', conversationId]
    : ['--continue'];
  return [...target, ...buildAntigravitySpawnArgs(ptyId, platform)];
}

/** The conversation an agy log is about: the first one it streams (later
 *  ones are subagents), else the first one it created. */
export function parseAgyLogConversationId(log: string): string | null {
  const streamed = log.match(/Streaming conversation ([0-9a-f-]{36})\b/i);
  if (streamed && CONVERSATION_ID.test(streamed[1])) return streamed[1];
  const created = log.match(/Created conversation ([0-9a-f-]{36})\b/i);
  return created && CONVERSATION_ID.test(created[1]) ? created[1] : null;
}

function conversationFromLog(ptyId: string): string | null {
  try {
    return parseAgyLogConversationId(fs.readFileSync(antigravityLogFile(ptyId), 'utf8'));
  } catch {
    return null;
  }
}

/** Shell form for external / bridged terminal windows. */
export function buildAntigravityResumeCommand(conversationId?: string): string {
  // A new terminal window has the current PATH, so the bare name is enough.
  return ['agy', ...buildAntigravityResumeArgs(conversationId)].join(' ');
}

/** Conversation ids from `lsof -Fn` output: open `presence/<id>.lock` files. */
export function parsePresenceLockIds(lsofOutput: string): string[] {
  const ids = new Set<string>();
  for (const line of lsofOutput.split('\n')) {
    if (!line.startsWith('n')) continue;
    const m = line.match(/\/presence\/([0-9a-f-]{36})\.lock$/i);
    if (m && CONVERSATION_ID.test(m[1])) ids.add(m[1]);
  }
  return [...ids];
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise(resolve => {
    execFile(cmd, args, { timeout: 2000, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve(error ? '' : stdout));
  });
}

/** The PTY pid plus its direct children: the lock is held by an agy child. */
async function processTree(pid: number): Promise<number[]> {
  const kids = (await run('/usr/bin/pgrep', ['-P', String(pid)]))
    .split('\n').map(Number).filter(n => Number.isSafeInteger(n) && n > 1);
  return [pid, ...kids];
}

/** The conversation the agy process `pid` is running, from its open lock file. */
export async function findAntigravityConversationForPid(pid: number, ptyId?: string): Promise<string | null> {
  if (process.platform === 'win32') return ptyId ? conversationFromLog(ptyId) : null;
  if (process.platform !== 'darwin' && process.platform !== 'linux') return null;
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const pids = await processTree(pid);
  const out = await run('lsof', ['-a', '-p', pids.join(','), '-Fn']);
  const ids = parsePresenceLockIds(out);
  // Two locks would mean a parent conversation is still open — wait for one.
  return ids.length === 1 ? ids[0] : null;
}

/**
 * After a spawn or resume: find the conversation id from the process, then
 * link its transcript once the file exists (agy writes it on the first turn).
 * Polls every second for 30 s, then every 10 s until linked or closed.
 */
export function scheduleAntigravityTranscriptCapture(
  stateManager: StateManager,
  sessionId: string,
  opts: { replaceExisting?: boolean } = {},
): void {
  let attempts = 0;
  const tick = async () => {
    attempts += 1;
    const session = stateManager.getSession(sessionId);
    if (!session || session.state === 'closed') return;
    if (session.transcriptPath && fs.existsSync(session.transcriptPath) && !opts.replaceExisting) return;
    const conversationId = await findAntigravityConversationForPid(session.pid, sessionId)
      ?? (session.providerSessionId && CONVERSATION_ID.test(session.providerSessionId) ? session.providerSessionId : null);
    const current = stateManager.getSession(sessionId);
    if (current !== session || current?.state === 'closed') return;
    if (conversationId) {
      if (session.providerSessionId !== conversationId) stateManager.setProviderSessionId(sessionId, conversationId);
      const transcript = antigravityTranscriptPath(conversationId);
      if (fs.existsSync(transcript)) {
        stateManager.attachProviderTranscript(sessionId, transcript, conversationId);
        console.log(`[antigravity] linked ${sessionId.slice(0, 18)} → ${conversationId}`);
        return;
      }
    }
    setTimeout(() => { void tick(); }, attempts < 30 ? 1000 : 10_000).unref?.();
  };
  setTimeout(() => { void tick(); }, 1000).unref?.();
}
