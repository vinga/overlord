import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** One session that had a live PTY when the server shut down. */
export interface LiveAtShutdownEntry {
  ovrId: string;
  sessionId: string;
  /** When this session was last seen with a live PTY. Persisted only on
   *  entries carried over un-resumed (see `mergeForShutdown`); on read, every
   *  entry gets one, defaulting to the capture's own timestamp. */
  capturedAt?: string;
}

/** Heartbeat variant — carries the PTY child's pid so an unclean-death
 *  recovery can prove the child is gone before resuming it. */
export interface LivePtyEntry extends LiveAtShutdownEntry {
  pid: number;
}

const DIR = path.join(os.homedir(), '.claude', 'overlord');
const FILE = path.join(DIR, 'live-at-shutdown.json');
const HEARTBEAT_FILE = path.join(DIR, 'live-pty.json');
/** Beyond this the recorded set is too stale to resume unprompted. */
const HEARTBEAT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Written by shutdown() before ptyManager.killAll() — after the kill, the
 *  in-memory ovrToPty map is the only record of which sessions were live. */
export function writeLiveAtShutdown(entries: LiveAtShutdownEntry[]): void {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = `${FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ capturedAt: new Date().toISOString(), entries }, null, 2));
    fs.renameSync(tmp, FILE);
  } catch (err) {
    console.warn('[live-at-shutdown] failed to persist:', (err as Error).message);
  }
}

/**
 * The set to persist at shutdown: sessions live right now, plus `pending` —
 * sessions the previous capture listed that auto-resume has not brought back
 * yet. Without the second half, a restart in the middle of a resume (2 at a
 * time, so ~40 sessions take over a minute) records only the ones already
 * back and silently drops the rest.
 *
 * Deduped by ovrId, live first. Live entries are written without a timestamp
 * (the file's own is theirs); pending ones keep theirs so the 24h guard in
 * `readLiveAtShutdown` counts from when the session was last really live.
 */
export function mergeForShutdown(
  live: LiveAtShutdownEntry[],
  pending: LiveAtShutdownEntry[],
  nowIso: string = new Date().toISOString(),
): LiveAtShutdownEntry[] {
  const out: LiveAtShutdownEntry[] = [];
  const seen = new Set<string>();
  for (const { ovrId, sessionId } of live) {
    if (seen.has(ovrId)) continue;
    seen.add(ovrId);
    out.push({ ovrId, sessionId });
  }
  for (const e of pending) {
    if (seen.has(e.ovrId)) continue;
    seen.add(e.ovrId);
    out.push({ ovrId: e.ovrId, sessionId: e.sessionId, capturedAt: e.capturedAt ?? nowIso });
  }
  return out;
}

/** Delete the capture: the resume queue has drained, or auto-resume is off
 *  (a capture is then good for one boot only). */
export function clearLiveAtShutdown(): void {
  try { fs.unlinkSync(FILE); } catch { /* ENOENT is the normal case */ }
}

/**
 * Read the capture WITHOUT deleting it. The file is a durable queue: it stays
 * on disk until the sessions it names are actually back (the boot code rewrites
 * it as the resume queue advances and clears it when the queue drains).
 * Deleting it on read lost every session whenever the server died again before
 * resuming them — a second restart during boot, a kill -9 — because the set
 * then lived only in the memory of a process that never ran shutdown().
 * Staleness is bounded per entry (24h), not by deleting the file.
 *
 * Returns null when no capture exists — callers must treat null as "unknown",
 * not "nothing was live".
 */
export function readLiveAtShutdown(): LiveAtShutdownEntry[] | null {
  try {
    if (!fs.existsSync(FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf-8')) as { capturedAt?: unknown; entries?: unknown };
    if (!Array.isArray(raw.entries)) { clearLiveAtShutdown(); return null; }
    const valid = raw.entries.filter((e): e is LiveAtShutdownEntry =>
      !!e && typeof (e as LiveAtShutdownEntry).ovrId === 'string'
        && typeof (e as LiveAtShutdownEntry).sessionId === 'string');
    // A carried entry keeps the time it was last live; one that has waited
    // through restarts for over 24h is too stale to resume unprompted.
    const fresh = valid.filter(e => {
      const t = typeof e.capturedAt === 'string' ? Date.parse(e.capturedAt) : NaN;
      return Number.isNaN(t) || Date.now() - t <= HEARTBEAT_MAX_AGE_MS;
    });
    if (fresh.length < valid.length) {
      console.log(`[live-at-shutdown] dropped ${valid.length - fresh.length} carried session(s) older than 24h`);
    }
    const fileAt = typeof raw.capturedAt === 'string' ? raw.capturedAt : new Date().toISOString();
    return fresh.map(e => ({
      ovrId: e.ovrId,
      sessionId: e.sessionId,
      capturedAt: typeof e.capturedAt === 'string' ? e.capturedAt : fileAt,
    }));
  } catch (err) {
    console.warn('[live-at-shutdown] failed to read capture:', (err as Error).message);
    try { fs.unlinkSync(FILE); } catch { /* ignore */ }
    return null;
  }
}

/** Continuously-maintained mirror of the live PTY set, written while the
 *  server runs so an unclean death (reboot, panic, kill -9) still leaves a
 *  record. `shutdown()` deletes it — the clean capture is authoritative. */
export function writeLivePtyHeartbeat(entries: LivePtyEntry[]): void {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = `${HEARTBEAT_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), entries }, null, 2));
    fs.renameSync(tmp, HEARTBEAT_FILE);
  } catch (err) {
    console.warn('[live-pty] failed to persist heartbeat:', (err as Error).message);
  }
}

/** Bump the heartbeat's mtime without rewriting it. The 24h age guard reads
 *  mtime as "when the server was last alive"; a write-on-change file alone
 *  goes stale while the live set stays the same (an overnight idle office),
 *  and the next unclean restart then refuses a perfectly current set. */
export function touchLivePtyHeartbeat(): void {
  try {
    const now = new Date();
    fs.utimesSync(HEARTBEAT_FILE, now, now);
  } catch { /* ENOENT: next changed tick rewrites it */ }
}

export function clearLivePtyHeartbeat(): void {
  try { fs.unlinkSync(HEARTBEAT_FILE); } catch { /* ENOENT is the normal case */ }
}

/** Non-consuming read of the heartbeat, for the boot reaper. Deliberately does
 *  NOT delete the file — `consumeLivePtyFallback` still owns that, and it runs
 *  after the reaper so it can see the (now dead) pids and accept the set. */
export function readLivePtyEntries(): LivePtyEntry[] {
  try {
    if (!fs.existsSync(HEARTBEAT_FILE)) return [];
    const raw = JSON.parse(fs.readFileSync(HEARTBEAT_FILE, 'utf-8')) as { entries?: unknown };
    if (!Array.isArray(raw.entries)) return [];
    return raw.entries.filter((e): e is LivePtyEntry =>
      !!e && typeof (e as LivePtyEntry).ovrId === 'string'
        && typeof (e as LivePtyEntry).sessionId === 'string'
        && typeof (e as LivePtyEntry).pid === 'number');
  } catch (err) {
    console.warn('[live-pty] failed to read heartbeat for reap:', (err as Error).message);
    return [];
  }
}

/** When the previous server was last known alive (the heartbeat's mtime), or null. */
export function livePtyHeartbeatAt(): number | null {
  try { return fs.statSync(HEARTBEAT_FILE).mtimeMs; } catch { return null; }
}

export function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the pid exists but belongs to another user — still alive.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Fallback for boots with no clean capture: read + delete the heartbeat and
 * decide whether it may be trusted. Returns null unless ALL hold:
 *  1. it parses into a non-empty entry array;
 *  2. it is younger than 24h — older sets are too stale to resume unprompted;
 *  3. it was written before the current OS boot (machine restarted, so every
 *     child is dead) OR every recorded pid is dead (kill -9 on this boot).
 *     Either way no orphaned PTY child is still running, so resuming cannot
 *     duplicate a live session.
 *
 * `recycledPids`: alive, but proven to be another program by now; counted as dead.
 */
export function consumeLivePtyFallback(recycledPids: ReadonlySet<number> = new Set()): LiveAtShutdownEntry[] | null {
  let raw: { updatedAt?: unknown; entries?: unknown };
  let writtenAtMs: number;
  try {
    if (!fs.existsSync(HEARTBEAT_FILE)) return null;
    writtenAtMs = fs.statSync(HEARTBEAT_FILE).mtimeMs;
    raw = JSON.parse(fs.readFileSync(HEARTBEAT_FILE, 'utf-8')) as typeof raw;
    fs.unlinkSync(HEARTBEAT_FILE);
  } catch (err) {
    console.warn('[live-pty] failed to read heartbeat:', (err as Error).message);
    clearLivePtyHeartbeat();
    return null;
  }
  if (!Array.isArray(raw.entries)) return null;
  const entries = raw.entries.filter((e): e is LivePtyEntry =>
    !!e && typeof (e as LivePtyEntry).ovrId === 'string'
      && typeof (e as LivePtyEntry).sessionId === 'string');
  if (entries.length === 0) return null;

  const ageMs = Date.now() - writtenAtMs;
  if (ageMs > HEARTBEAT_MAX_AGE_MS) {
    console.log(`[live-pty] ignoring heartbeat: ${Math.round(ageMs / 3_600_000)}h old (max 24h)`);
    return null;
  }
  const bootedAtMs = Date.now() - os.uptime() * 1000;
  const preBoot = writtenAtMs < bootedAtMs;
  if (!preBoot) {
    const alive = entries.filter(e => isPidAlive(e.pid) && !recycledPids.has(e.pid));
    if (alive.length > 0) {
      console.log(`[live-pty] ignoring heartbeat: ${alive.length} recorded PTY child(ren) still alive — server died but sessions did not`);
      return null;
    }
  }
  console.log(`[live-pty] heartbeat accepted (${preBoot ? 'written before this boot' : 'all recorded pids dead'})`);
  return entries.map(({ ovrId, sessionId }) => ({ ovrId, sessionId }));
}
