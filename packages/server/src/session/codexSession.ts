import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFile } from 'child_process';
import type { StateManager } from './stateManager.js';
import { matchRolloutByMarker, rolloutHoldersWin, type RolloutHolders } from './codexRolloutWin.js';

/**
 * Every Codex session Overlord launches runs with full access: no sandbox, no
 * approval prompts. Passed explicitly so a spawn doesn't depend on the user's
 * `~/.codex/config.toml`. A ChatGPT workspace policy can still override it.
 */
const CODEX_FULL_ACCESS_FLAG = '--dangerously-bypass-approvals-and-sandbox';

/** Session identity for tools run inside Codex (bin/ovr-watch). Not the PTY
 *  env: Codex runs commands in a shared app-server daemon that keeps the env of
 *  whichever TUI started it, so every Codex session would report as the first
 *  one. A config override is applied per thread. */
function overlordEnvArgs(ptyId?: string): string[] {
  if (!ptyId || !/^[\w.-]+$/.test(ptyId)) return [];
  return ['-c', `shell_environment_policy.set.OVERLORD_PTY_ID="${ptyId}"`];
}

export function buildCodexSpawnArgs(ptyId?: string): string[] {
  return [CODEX_FULL_ACCESS_FLAG, ...overlordEnvArgs(ptyId)];
}

/** Resume a specific Codex session by its id. `--last` is only a fallback: it
 *  picks the newest session in the cwd, which is the wrong conversation once
 *  two Codex workers share a directory. */
export function buildCodexResumeArgs(providerSessionId?: string, ptyId?: string): string[] {
  const target = providerSessionId && /^[0-9a-f-]{8,64}$/i.test(providerSessionId) ? providerSessionId : '--last';
  return ['resume', target, CODEX_FULL_ACCESS_FLAG, ...overlordEnvArgs(ptyId)];
}

/** Shell form for external / bridged terminal windows. */
export function buildCodexResumeCommand(providerSessionId?: string): string {
  return ['codex', ...buildCodexResumeArgs(providerSessionId)].join(' ');
}

/**
 * Codex writes one rollout jsonl per session under
 * `~/.codex/sessions/YYYY/MM/DD/rollout-<iso>-<uuid>.jsonl`. Its first line is a
 * `session_meta` record carrying the codex session id + cwd.
 *
 * The PTY process's open rollout file proves ownership. Directory and mtime
 * cannot distinguish concurrent workers in the same project.
 */
export interface CodexRollout {
  sessionId: string;
  transcriptPath: string;
}

function sessionsRoot(): string {
  return path.join(os.homedir(), '.codex', 'sessions');
}

function normalize(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** Newest day directories (`YYYY/MM/DD`) — a spawn lands in today's; the
 *  second-newest branch at each level survives a midnight/month rollover. */
function recentDayDirs(root: string, dayBreadth = 2): string[] {
  const descend = (dir: string, depth: number): string[] => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const keep = depth === 0 ? dayBreadth : 2;
    const dirs = entries.filter(e => e.isDirectory()).map(e => e.name).sort().reverse().slice(0, keep);
    if (depth === 0) return dirs.map(d => path.join(dir, d));
    return dirs.flatMap(d => descend(path.join(dir, d), depth - 1));
  };
  return descend(root, 2);
}

/** First line of the file, read in chunks — codex's `session_meta` record is
 *  well over 16KB (it embeds the base instructions), so a fixed-size head read
 *  truncates it mid-JSON. Capped at 1MB. */
function readFirstLine(filePath: string): string | null {
  const CHUNK = 64 * 1024;
  const MAX = 1024 * 1024;
  const fd = fs.openSync(filePath, 'r');
  try {
    let acc = '';
    let offset = 0;
    while (offset < MAX) {
      const buf = Buffer.alloc(CHUNK);
      const read = fs.readSync(fd, buf, 0, CHUNK, offset);
      if (read <= 0) break;
      offset += read;
      acc += buf.toString('utf-8', 0, read);
      const nl = acc.indexOf('\n');
      if (nl >= 0) return acc.slice(0, nl);
    }
    return acc.length > 0 ? acc : null;
  } finally {
    fs.closeSync(fd);
  }
}

function readMeta(filePath: string): { sessionId: string; cwd: string } | null {
  try {
    const firstLine = readFirstLine(filePath);
    if (!firstLine || !firstLine.trim()) return null;
    const parsed = JSON.parse(firstLine) as {
      type?: string;
      payload?: { id?: string; cwd?: string };
    };
    if (parsed.type !== 'session_meta' || !parsed.payload?.id || !parsed.payload.cwd) return null;
    return { sessionId: parsed.payload.id, cwd: parsed.payload.cwd };
  } catch {
    return null;
  }
}

/** Read paths from the process itself: cwd and modification time cannot prove
 * ownership when several Codex workers are active in the same project. */
async function processRolloutPaths(pid: number): Promise<string[]> {
  if (process.platform === 'linux') {
    try {
      const directory = `/proc/${pid}/fd`;
      const files = await fs.promises.readdir(directory);
      const paths = await Promise.all(files.map(async fd => {
        try { return await fs.promises.readlink(path.join(directory, fd)); } catch { return ''; }
      }));
      return paths.filter(p => /(?:^|\/)rollout-[^/]+\.jsonl$/.test(p));
    } catch { return []; }
  }
  if (process.platform !== 'darwin') return [];
  return new Promise(resolve => {
    execFile('/usr/sbin/lsof', ['-a', '-p', String(pid), '-Fn'], { timeout: 2000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) { resolve([]); return; }
      resolve(stdout.split('\n').filter(line => line.startsWith('n')).map(line => line.slice(1))
        .filter(p => /(?:^|\/)rollout-[^/]+\.jsonl$/.test(p)));
    });
  });
}

export async function findCodexRolloutForPid(
  pid: number,
  readPaths: (pid: number) => Promise<string[]> = processRolloutPaths,
): Promise<CodexRollout | null> {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const paths = [...new Set(await readPaths(pid))];
  // A process may briefly read a parent transcript while opening its own.
  // Wait for the unique active file rather than guessing between them.
  if (paths.length !== 1) return null;
  const meta = readMeta(paths[0]);
  return meta ? { sessionId: meta.sessionId, transcriptPath: paths[0] } : null;
}

/**
 * Windows stand-in for findCodexRolloutForPid: the newest rollouts not claimed
 * by another live session, asked which process holds them open, matched on
 * this PTY's `OVERLORD_PTY_ID` marker in that process's command line. With
 * `freshSinceMs` it probes only when a candidate was written since then (a
 * fresh spawn's rollout appears at TUI start). A resume passes undefined:
 * `codex resume` reopens the old file and writes to it only after a turn.
 */
export async function findCodexRolloutForPtyMarkerWin(
  ptyId: string,
  freshSinceMs: number | undefined,
  claimed: Set<string>,
  readHolders: (files: string[]) => Promise<RolloutHolders[]> = rolloutHoldersWin,
): Promise<CodexRollout | null> {
  const candidates: { file: string; mtime: number }[] = [];
  for (const dir of recentDayDirs(sessionsRoot(), 2)) {
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!/^rollout-.+\.jsonl$/.test(name)) continue;
      const file = path.join(dir, name);
      if (claimed.has(normalize(file))) continue;
      try { candidates.push({ file, mtime: fs.statSync(file).mtimeMs }); } catch { /* vanished */ }
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  const recent = candidates.slice(0, 12);
  if (recent.length === 0) return null;
  if (freshSinceMs !== undefined && !recent.some(c => c.mtime >= freshSinceMs - 5_000)) return null;
  const file = matchRolloutByMarker(await readHolders(recent.map(c => c.file)), ptyId);
  if (!file) return null;
  const meta = readMeta(file);
  return meta ? { sessionId: meta.sessionId, transcriptPath: file } : null;
}

/**
 * Newest codex rollout for `cwd` written after `startedAfterMs`. Returns null
 * while codex is still booting — the rollout appears once the session starts,
 * so callers poll.
 */
export function findLatestCodexRollout(cwd: string, startedAfterMs: number): CodexRollout | null {
  return scanRollouts(rollout => normalize(rollout.cwd) === normalize(cwd), startedAfterMs);
}

/**
 * The rollout belonging to a known codex session id, regardless of age. Used to
 * re-link a session across a server restart, where "newest in this cwd" would
 * happily claim a rollout that belongs to some other codex worker.
 */
export function findCodexRolloutBySessionId(codexSessionId: string): CodexRollout | null {
  return scanRollouts(rollout => rollout.sessionId === codexSessionId, 0, 8);
}

function scanRollouts(
  match: (meta: { sessionId: string; cwd: string }) => boolean,
  startedAfterMs: number,
  dayBreadth = 2,
): CodexRollout | null {
  const candidates: { file: string; mtime: number }[] = [];
  for (const dir of recentDayDirs(sessionsRoot(), dayBreadth)) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(dir, name);
      try {
        const stat = fs.statSync(file);
        if (stat.mtimeMs < startedAfterMs) continue;
        candidates.push({ file, mtime: stat.mtimeMs });
      } catch {
        // vanished mid-scan
      }
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  for (const { file } of candidates) {
    const meta = readMeta(file);
    if (meta && match(meta)) {
      return { sessionId: meta.sessionId, transcriptPath: file };
    }
  }
  return null;
}

/**
 * Codex writes its rollout jsonl only once the session is under way, so poll
 * for it after spawn and attach it to the session. Without this the worker is
 * terminal-only — no conversation, no transcript-driven state.
 */
export function scheduleCodexTranscriptCapture(
  stateManager: StateManager,
  sessionId: string,
  cwd: string,
  startedAfterMs: number,
  // Resume: `codex resume` continues into a *new* rollout file, so the path
  // already on the session is stale and must be replaced once the new one
  // appears. Fresh spawns stop as soon as they have any path.
  opts: { replaceExisting?: boolean } = {},
): void {
  // Codex only writes the rollout on the first turn, which may be minutes after
  // spawn (or never, if the user just looks at the TUI). Poll fast at first,
  // then back off to 10s and keep going until the session is linked or closed.
  let attempts = 0;
  let lastWinProbe = 0;
  const captureStartedAt = Date.now();
  const tick = async () => {
    attempts += 1;
    const session = stateManager.getSession(sessionId);
    if (!session || session.state === 'closed') return;
    if (session.transcriptPath && !opts.replaceExisting) return;
    // Windows: no per-process open-file listing — ask which process holds each
    // rollout (PowerShell, ~1 s): every 5 s for 2 min, then every 60 s.
    let winFound: CodexRollout | null = null;
    const winEvery = Date.now() - captureStartedAt < 120_000 ? 5_000 : 60_000;
    if (process.platform === 'win32' && Date.now() - lastWinProbe >= winEvery) {
      lastWinProbe = Date.now();
      const claimed = new Set(stateManager.getAllSessionIds().flatMap(id => {
        if (id === sessionId) return [];
        const other = stateManager.getSession(id);
        return other?.transcriptPath && other.state !== 'closed' ? [normalize(other.transcriptPath)] : [];
      }));
      winFound = await findCodexRolloutForPtyMarkerWin(sessionId, opts.replaceExisting ? undefined : startedAfterMs, claimed);
    }
    const found = winFound
      ?? await findCodexRolloutForPid(session.pid)
      ?? (session.providerSessionId ? findCodexRolloutBySessionId(session.providerSessionId) : null);
    // Recheck after the process lookup: a closed/replaced PTY must not attach.
    const current = stateManager.getSession(sessionId);
    if (current !== session || current?.state === 'closed') return;
    // Only a live session blocks the claim. A closed one keeps its old
    // transcriptPath, and `codex resume` appends to that same rollout — so a
    // worker resuming an old thread would otherwise never link (PTY, no chat).
    const claimedByOther = found && stateManager.getAllSessionIds().some(id => {
      if (id === sessionId) return false;
      const other = stateManager.getSession(id);
      return other?.transcriptPath === found.transcriptPath && other.state !== 'closed';
    });
    if (found && !claimedByOther) {
      stateManager.attachProviderTranscript(sessionId, found.transcriptPath, found.sessionId);
      console.log(`[codex] linked ${sessionId.slice(0, 18)} → ${found.transcriptPath}`);
      return;
    }
    setTimeout(() => { void tick(); }, attempts < 30 ? 1000 : 10_000).unref?.();
  };
  setTimeout(() => { void tick(); }, 1000).unref?.();
}
