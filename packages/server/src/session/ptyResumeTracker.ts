import { normalizePath } from './pathNormalize.js';

const RESUME_TTL_MS = 60_000;
const FRESH_PTY_TTL_MS = 5 * 60 * 1000;

interface ResumeEntry { resumeSessionId: string; timestamp: number }
interface HydrateRecord {
  overlordId: string;
  lineage: { currentSessionId: string };
  pendingResume?: { cwd: string; at: number };
}

/**
 * Owns all "PTY spawn / resume in-flight" state.
 *
 * Per CLAUDE.md: pending resume is marker-keyed first, cwd-keyed as fallback.
 * Cwd-keyed alone loses the target on the second concurrent resume — both
 * keys still exist here. Callers consume marker first, cwd second.
 *
 * Persistence to sessionStore is the caller's responsibility; this tracker
 * only owns in-memory state.
 */
export class PtyResumeTracker {
  private pendingResumes = new Map<string, ResumeEntry>();
  private pendingResumesByMarker = new Map<string, ResumeEntry>();
  private pendingPtySpawns = new Map<string, number>();
  /**
   * cwd → ptyIds of the recent fresh PTY spawns in that directory (→ spawn time).
   * Last-resort link for a session file that first appears without its --name
   * field, when its pid is not a known PTY pid either.
   */
  private pendingPtySpawnIds = new Map<string, Map<string, number>>();
  /**
   * ptyIds spawned as FRESH sessions (terminal:start, not terminal:resume),
   * mapped to insertion timestamp for TTL cleanup. Used by addOrUpdate to
   * skip the cwd-keyed pendingResumes lookup and prevent stale resume state
   * from contaminating an unrelated fresh spawn. Entries are not consumed
   * on lookup because a single PTY may trigger multiple addOrUpdate calls.
   */
  private freshPtySpawns = new Map<string, number>();

  trackResume(cwd: string, resumeSessionId: string): { key: string; ts: number } {
    const key = normalizePath(cwd);
    const now = Date.now();
    this.pendingResumes.set(key, { resumeSessionId, timestamp: now });
    return { key, ts: now };
  }

  trackResumeByMarker(ptyId: string, resumeSessionId: string): void {
    const now = Date.now();
    this.pendingResumesByMarker.set(ptyId, { resumeSessionId, timestamp: now });
    for (const [key, entry] of this.pendingResumesByMarker) {
      if (now - entry.timestamp > RESUME_TTL_MS) this.pendingResumesByMarker.delete(key);
    }
  }

  consumeResumeByMarker(ptyId: string): string | undefined {
    const entry = this.pendingResumesByMarker.get(ptyId);
    if (!entry) return undefined;
    if (Date.now() - entry.timestamp > RESUME_TTL_MS) {
      this.pendingResumesByMarker.delete(ptyId);
      return undefined;
    }
    this.pendingResumesByMarker.delete(ptyId);
    return entry.resumeSessionId;
  }

  /** Non-consuming marker lookup (TTL-filtered). Used by the skip-interim guard
   *  so a resume's interim UUID can be correlated to ITS OWN ___OVR:<marker>,
   *  never to another session's resume sharing the cwd (marker-keyed, per
   *  CLAUDE.md — cwd-keyed mis-skips legitimate resumes in crowded rooms). */
  peekResumeByMarker(ptyId: string): string | undefined {
    const entry = this.pendingResumesByMarker.get(ptyId);
    if (!entry) return undefined;
    if (Date.now() - entry.timestamp > RESUME_TTL_MS) return undefined;
    return entry.resumeSessionId;
  }

  hasResume(cwd: string): boolean {
    const entry = this.pendingResumes.get(normalizePath(cwd));
    return entry != null && Date.now() - entry.timestamp < RESUME_TTL_MS;
  }

  getResumeTarget(cwd: string): string | undefined {
    const entry = this.pendingResumes.get(normalizePath(cwd));
    if (entry && Date.now() - entry.timestamp < RESUME_TTL_MS) return entry.resumeSessionId;
    return undefined;
  }

  /** Returns the raw entry without TTL filtering — used by addOrUpdate. */
  peekResumeEntry(cwd: string): ResumeEntry | undefined {
    return this.pendingResumes.get(normalizePath(cwd));
  }

  /** Drops the cwd-keyed entry. Returns the resumeSessionId that was stored, or undefined. */
  clearResume(cwd: string): string | undefined {
    const key = normalizePath(cwd);
    const entry = this.pendingResumes.get(key);
    if (!entry) return undefined;
    this.pendingResumes.delete(key);
    return entry.resumeSessionId;
  }

  /** Mark a PTY spawn pending. If ptySessionId is provided and a stale resume
   *  in this cwd exists, returns its sessionId (caller must clear persistence). */
  trackPtySpawn(cwd: string, ptySessionId?: string): { staleResumeCleared?: string } {
    const key = normalizePath(cwd);
    const now = Date.now();
    this.pendingPtySpawns.set(key, now);
    if (!ptySessionId) return {};
    this.freshPtySpawns.set(ptySessionId, now);
    const ids = this.pendingPtySpawnIds.get(key) ?? new Map<string, number>();
    for (const [id, ts] of ids) if (now - ts > FRESH_PTY_TTL_MS) ids.delete(id);
    ids.set(ptySessionId, now);
    this.pendingPtySpawnIds.set(key, ids);
    for (const [k, ts] of this.freshPtySpawns) {
      if (now - ts > FRESH_PTY_TTL_MS) this.freshPtySpawns.delete(k);
    }
    const stale = this.pendingResumes.get(key);
    if (!stale) return {};
    this.pendingResumes.delete(key);
    return { staleResumeCleared: stale.resumeSessionId };
  }

  hasPtySpawn(cwd: string): boolean {
    return this.pendingPtySpawns.has(normalizePath(cwd));
  }

  getPtySpawnTs(cwd: string): number | undefined {
    return this.pendingPtySpawns.get(normalizePath(cwd));
  }

  /** The ptyId of the ONE spawn in this cwd still waiting for its session.
   *  Several waiting → undefined: picking one would swap their names. */
  getSolePtyIdForCwd(cwd: string, isWaiting: (ptyId: string) => boolean): string | undefined {
    const waiting = [...(this.pendingPtySpawnIds.get(normalizePath(cwd))?.keys() ?? [])].filter(isWaiting);
    return waiting.length === 1 ? waiting[0] : undefined;
  }

  consumePtySpawn(cwd: string): void {
    this.pendingPtySpawns.delete(normalizePath(cwd));
  }

  isFreshSpawn(ptyId: string): boolean {
    return this.freshPtySpawns.has(ptyId);
  }

  consumeFreshSpawn(ptyId: string): void {
    this.freshPtySpawns.delete(ptyId);
  }

  /** Hydrate cwd-keyed pendingResumes from sessionStore on boot.
   *  Returns ovrIds whose pendingResume expired and should be cleared in storage. */
  hydrate(records: Iterable<HydrateRecord>, now: number = Date.now()): { expiredOvrIds: string[] } {
    const expired: string[] = [];
    for (const rec of records) {
      const pr = rec.pendingResume;
      if (!pr) continue;
      if (now - pr.at >= RESUME_TTL_MS) {
        expired.push(rec.overlordId);
        continue;
      }
      this.pendingResumes.set(pr.cwd, {
        resumeSessionId: rec.lineage.currentSessionId,
        timestamp: pr.at,
      });
    }
    return { expiredOvrIds: expired };
  }
}
