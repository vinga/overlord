import * as fs from 'fs';
import type { PendingStopAction } from './pendingStop.js';
import * as path from 'path';
import * as os from 'os';
import { exec, execSync } from 'child_process';
import type { Session, Room, OfficeSnapshot, WorkerState, Subagent, OverlordSession, JiraIssueMeta, PrRefMeta, PendingQuestionSet, PlanSummary, WorkerIcon, BackgroundTask, BackgroundProgress, SessionReview, DeskSpan, Pin, ActivityItem, SessionView, RoomAnswer, SessionWorktree } from '../types.js';
import { getBridgePath } from '../pty/pipeInjector.js';
import { GitWatcher } from '../git/gitWatcher.js';
import { PrCache } from '../git/prCache.js';
import { PrHistoryStore } from '../git/prHistoryStore.js';
import { PrMetaCache } from '../git/prMetaCache.js';
import { prRefKey, splitPrRef } from '../git/prRef.js';
import { branchRefKey } from '../git/pushRef.js';
import { isLinkedWorktreeOf, mergeWorktrees, sameWorktreePath, worktreeMainFolder } from '../git/worktrees.js';
import { readGitAhead } from '../git/gitStatus.js';
import { readLastFetch } from '../git/gitFetch.js';
import { viewAttentionCount, replaceView } from './views.js';
import { parseViewBlocks } from './viewMarker.js';
import { orderJiraKeys, sanitizeTicketOrder } from './ticketOrder.js';
export { TICKET_ORDER_MAX } from './ticketOrder.js';
import { derivePipeNameFromMarker } from '../bridge/bridgeNameUtils.js';
import { withOlderWorktrees } from './worktreeBackfill.js';
import { answerHeads } from './roomAnswers.js';
import { homeRoomCwd, sessionRoomCwd, readRoomConfig, writeRoomConfig, listConfiguredRoomSlugs, slugForCwd, matchRoom, type RoomRef } from './roomConfig.js';
import { sessionStore, scrubReplacedBy } from './sessionStore.js';
import { migrateKnownSessions } from './migrateKnownSessions.js';
import { migratePendingResumes } from './migratePendingResumes.js';
import { migrateDeletedSessions } from './migrateDeletedSessions.js';
import { globalSettingsStore, type VoiceInputConfig } from './globalSettingsStore.js';
import { getCachedJiraMeta, invalidateJiraKeys } from './jiraTitleCache.js';
import { jiraKeyOfPin, prRefOfPin, pinnedJiraKeys, pinnedPrRefs, withoutPinsFor, frontPin, classifyPinUrl, upsertPin } from './pins.js';
import { ClearLifecycleManager } from './clearLifecycleManager.js';
import { PtyResumeTracker } from './ptyResumeTracker.js';
import { OvrIdReservation } from './ovrIdReservation.js';
import { PendingSpawnIcons, PendingSpawnNames, PendingSpawnValues } from './pendingSpawnIcons.js';
import { normalizePath } from './pathNormalize.js';
import { isWorkerProjectSlug } from './workerProjects.js';
import { log } from '../logger.js';

const QUERY_WORKER_CWD = path.join(os.homedir(), '.claude', 'overlord', 'query-worker');
const CLAUDE_SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');

function sweepOrphanQueryWorkerFiles(): void {
  try {
    if (!fs.existsSync(CLAUDE_SESSIONS_DIR)) return;
    for (const file of fs.readdirSync(CLAUDE_SESSIONS_DIR)) {
      if (!file.endsWith('.json')) continue;
      const filePath = path.join(CLAUDE_SESSIONS_DIR, file);
      try {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as { cwd?: string };
        if (data.cwd && path.normalize(data.cwd) === path.normalize(QUERY_WORKER_CWD)) {
          fs.unlinkSync(filePath);
        }
      } catch { /* skip unreadable */ }
    }
  } catch { /* ignore */ }
}

const WINDOWS_PROCESS_LIST_CMD = `powershell -NoProfile -EncodedCommand ${Buffer.from(
  `Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name -EA SilentlyContinue | ForEach-Object { Write-Host "$($_.ProcessId)|$($_.ParentProcessId)|$($_.Name)" }`,
  'utf16le',
).toString('base64')}`;

/** `pid|parentPid|name` lines → lookup map. */
export function parseWindowsProcessList(out: string): Map<number, { parentPid: number; name: string }> {
  const procMap = new Map<number, { parentPid: number; name: string }>();
  for (const line of out.split('\n')) {
    const parts = line.trim().split('|');
    if (parts.length < 3) continue;
    const pid = parseInt(parts[0], 10);
    const parentPid = parseInt(parts[1], 10);
    if (!isNaN(pid) && !isNaN(parentPid)) procMap.set(pid, { parentPid, name: parts[2].toLowerCase().trim() });
  }
  return procMap;
}

/** Background snapshots on Windows run at most this often: each costs seconds of
 *  CPU on a busy machine, and new claude pids can arrive in bursts. */
const PROCESS_SNAPSHOT_MIN_GAP_MS = 15_000;

/**
 * Batch-query all process parent/name info in one OS call, then walk chains in JS.
 * Windows: single `Get-CimInstance Win32_Process` call.
 * macOS/Linux: single `ps -eo pid,ppid,comm` call.
 * Returns a lookup map: pid → { parentPid, name }.
 */
function getAllProcessInfo(): Map<number, { parentPid: number; name: string }> {
  const procMap = new Map<number, { parentPid: number; name: string }>();
  if (process.env.OVERLORD_PROCESS_SNAPSHOT === '0') return procMap; // tests: 1-10 s per StateManager on Windows
  try {
    if (process.platform === 'win32') {
      return parseWindowsProcessList(execSync(WINDOWS_PROCESS_LIST_CMD, { encoding: 'utf-8', timeout: 10000 }));
    } else {
      // macOS/Linux: ps is fast and universally available
      const out = execSync('ps -eo pid,ppid,comm', { encoding: 'utf-8', timeout: 5000 }).trim();
      for (const line of out.split('\n').slice(1)) { // skip header
        const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
        if (match) {
          const pid = parseInt(match[1], 10);
          const parentPid = parseInt(match[2], 10);
          const name = path.basename(match[3]).toLowerCase().trim();
          if (!isNaN(pid) && !isNaN(parentPid)) procMap.set(pid, { parentPid, name });
        }
      }
    }
  } catch { /* ignore — process checks are best-effort */ }
  return procMap;
}

/**
 * Pure selection for the hourly PR-history refresh. Given each active room's
 * live-polled branch, the universe of known cwds, and a per-cwd PR-history
 * lookup, returns the (cwd, branch) worklist to refresh: every room, active or
 * archived, and only entries whose last-known state is not MERGED (terminal).
 * The one branch skipped is an active room's checked-out branch — the live TTL
 * already polls it; older branches in that room are polled by nothing else.
 * Deduped by cwd+branch. Extracted from StateManager so it can be unit-tested
 * without booting the server.
 */
export function selectArchivedPrTargets(
  livePolledBranches: Map<string, string | undefined>,
  allCwds: Iterable<string>,
  historyFor: (cwd: string) => Array<{ state: string; branch: string }>,
): Array<{ cwd: string; branch: string }> {
  const candidateCwds = new Set<string>(livePolledBranches.keys());
  for (const cwd of allCwds) {
    if (cwd) candidateCwds.add(cwd);
  }
  const seen = new Set<string>();
  const targets: Array<{ cwd: string; branch: string }> = [];
  for (const cwd of candidateCwds) {
    for (const entry of historyFor(cwd)) {
      if (entry.state === 'MERGED') continue; // terminal — never re-poll
      if (!entry.branch) continue;
      if (livePolledBranches.get(cwd) === entry.branch) continue; // live TTL covers it
      const key = `${cwd}\n${entry.branch}`; // newline: safe vs spaces in mac paths
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ cwd, branch: entry.branch });
    }
  }
  return targets;
}
import {
  findTranscriptPath,
  findTranscriptPathAnywhere,
  readTranscriptState,
  readSubagents,
  readSlug,
  readProposedName,
  readTeammate,
  clearSessionCaches,
} from './transcriptReader.js';
import { syncSession as syncProgress, getProgressCards } from './progressStore.js';
import { ensureShadow } from './transcriptShadow.js';
import { findCodexRolloutBySessionId } from './codexSession.js';
import type { RawSession } from './sessionWatcher.js';
import { saveReview, loadReview, readReview, reviewAfterMessages, type ReviewState } from '../ai/taskStorage.js';
import { artifactStore } from '../artifacts/artifactStore.js';
// Safe edge: archiveManager imports only sessionStore + types, never stateManager.
import { archiveManager } from '../archive/archiveManager.js';
import type { ArtifactStatus } from '../artifacts/types.js';
import { isManagedProvider, type ManagedProvider } from '../types.js';
import { antigravityTranscriptPath } from './antigravitySession.js';
import { COMPACT_STICKY_TTL_MS, isIdleCompaction } from '../pty/compactDetect.js';
import { isSyntheticUserText, readConversation } from './questionIndex.js';
import { nextNameForTitle, parseTitleSentinel, shouldAdoptArchived, shouldApplyTitleOnInsert, titleFromFirstWords, titleStampForRename } from './titleRules.js';
// Re-exported: these lived here before; callers import them from stateManager.
export { ADOPT_COOLDOWN_MS, nextNameForTitle, parseTitleSentinel, shouldAdoptArchived, shouldApplyTitleOnInsert, titleStampForRename } from './titleRules.js';
import { JIRA_DISMISSED_MAX, JIRA_KEYS_MAX, MUTED_SPEECH_MAX, PR_DISMISSED_MAX, mergeByTime, mergeJiraKeys, mergePrRefs, mergeSkillsUsed, mergeWorkRefs, newestUserMessageTs, overlayFeed, sideItemsFromRecord, trimActivityFeed, trimSubagentFeeds } from './feedMerge.js';
export { MUTED_SPEECH_MAX, PR_REFS_MAX, mergeByTime, mergeJiraKeys, mergePrRefs, mergeSkillsUsed, mergeWorkRefs } from './feedMerge.js';

function planStatusFromClaude(status: 'approved' | 'rejected' | 'pending'): ArtifactStatus {
  if (status === 'approved') return 'active';
  if (status === 'rejected') return 'archived';
  return 'draft';
}

function derivePlanTitle(plan: string): string {
  const firstLine = plan.split('\n').map(l => l.trim()).find(l => l.length > 0) ?? 'Plan';
  const stripped = firstLine.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '');
  return stripped.length > 80 ? stripped.slice(0, 77) + '…' : stripped;
}

function shallowArrayEquals(a: unknown[] | undefined, b: unknown[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Membership-only comparison of pending background tasks. `lastOutputAt` moves
 *  every time the command writes a byte — comparing it would broadcast a snapshot
 *  on every poll for any session tailing a chatty background job. */
// Stable reference per source array: unfocused snapshots re-filter every tick,
// and a fresh array each time would defeat the client's memoized Worker.
const runningProgressCache = new WeakMap<BackgroundProgress[], BackgroundProgress[] | undefined>();
function runningProgressOnly(cards: BackgroundProgress[]): BackgroundProgress[] | undefined {
  if (runningProgressCache.has(cards)) return runningProgressCache.get(cards);
  const running = cards.filter(p => p.status === 'running');
  const out = running.length > 0 ? running : undefined;
  runningProgressCache.set(cards, out);
  return out;
}

function backgroundTasksEqual(a: BackgroundTask[] | undefined, b: BackgroundTask[] | undefined): boolean {
  if (a === b) return true;
  if ((a?.length ?? 0) !== (b?.length ?? 0)) return false;
  if (!a || !b) return true;
  for (let i = 0; i < a.length; i++) {
    if (a[i].toolUseId !== b[i].toolUseId) return false;
  }
  return true;
}

/**
 * Transcript for a codex/opencode session. A stored path under
 * ~/.claude/projects is a stray hard link to the rollout — reading through it
 * picks the Claude parser and yields an empty feed — so codex falls back to
 * looking the rollout up by its own session id.
 */
function managedProviderTranscript(
  provider: Session['provider'],
  storedPath: string | undefined,
  providerSessionId: string | undefined,
): string | undefined {
  const isStrayClaudeLink = (p: string) => p.replace(/\\/g, '/').includes('/.claude/projects/');
  if (storedPath && !isStrayClaudeLink(storedPath) && fs.existsSync(storedPath)) return storedPath;
  if (provider === 'codex' && providerSessionId) {
    return findCodexRolloutBySessionId(providerSessionId)?.transcriptPath;
  }
  if (provider === 'antigravity' && providerSessionId && /^[0-9a-f-]{36}$/i.test(providerSessionId)) {
    const p = antigravityTranscriptPath(providerSessionId);
    return fs.existsSync(p) ? p : undefined;
  }
  return undefined;
}

export function resolveTranscriptPath(session: {
  cwd: string;
  sessionId: string;
  resumedFrom?: string;
  transcriptPath?: string;
  provider?: Session['provider'];
  providerSessionId?: string;
}): string | null {
  // Canonical sessionId-derived path always wins when it exists. A cached
  // transcriptPath may point to the parent file from --fork-session, set
  // before the new fork's jsonl was written; canonical must override it
  // once the fork file appears.
  //
  // Not for codex/opencode: their linked rollout is the only truth. A
  // `~/.claude/projects/<slug>/<sid>.jsonl` under their sid is a stray hard link
  // (shadow restore) to the same bytes, and the reader picks its parser by
  // path — read via the .claude path, a codex rollout parses as an empty feed.
  if (isManagedProvider(session.provider)) {
    const managed = managedProviderTranscript(session.provider, session.transcriptPath, session.providerSessionId);
    if (managed) return managed;
  }
  const canonical = findTranscriptPath(session.cwd, session.sessionId);
  if (canonical) return canonical;
  if (session.transcriptPath && fs.existsSync(session.transcriptPath)) {
    return session.transcriptPath;
  }
  const anywhere = findTranscriptPathAnywhere(session.sessionId);
  if (anywhere) return anywhere;
  if (session.resumedFrom) {
    return findTranscriptPath(session.cwd, session.resumedFrom) ?? findTranscriptPathAnywhere(session.resumedFrom);
  }
  return null;
}

/** A long agent message for the list's hover card: its opening paragraph(s)
 *  and closing ones, cut on blank lines so a table, list or code fence is
 *  never split (the card renders markdown). Falls back to a plain cut. */
export function headAndTail(text: string, headMax = 400, tailMax = 1200): string {
  if (text.length <= headMax + tailMax) return text;
  const headBreak = text.lastIndexOf('\n\n', headMax);
  const head = text.slice(0, headBreak > 0 ? headBreak : 150).trimEnd();
  const tailStart = text.indexOf('\n\n', text.length - tailMax);
  const tail = text.slice(tailStart !== -1 && text.length - tailStart > 60 ? tailStart : text.length - tailMax).trimStart();
  return `${head}\n…\n${tail}`;
}

export class StateManager {
  private sessions: Map<string, Session> = new Map();
  private onChangeCallback: () => void;
  private onChangePending = false;
  private broadcastSuppressed = false;
  private resumeTracker = new PtyResumeTracker();
  /** Sid → expiry epoch ms. Defensive guard against the brief window between
   *  `markDeleted` (sync) and the deferred file unlinks in `deleteSession`.
   *  In-memory only — restart-survival is unnecessary because every backing
   *  file is unlinked before the next boot. Replaces deleted-sessions.json. */
  private recentlyDeletedSids: Map<string, number> = new Map();
  private static readonly DELETED_SID_TTL_MS = 60_000;
  private static readonly IDE_NAME_CACHE_CAP = 64;
  private ideNameCache = new Map<string, { mtimeMs: number; result: { name: string; idePid: number } | undefined }>();
  /** Full process snapshot for fast chain walks — populated on startup, refreshed lazily. */
  private processSnapshot = new Map<number, { parentPid: number; name: string }>();
  private processSnapshotAge = 0;
  /** pid → timestamp of a failed `ps` lookup. See getProcessInfoFallback. */
  private processInfoMisses = new Map<number, number>();
  /** pid → resolved IDE display name (or null for "no IDE ancestor"). The parent
   *  chain of a live pid never changes, so this is resolved at most once per pid
   *  instead of on every addOrUpdate tick. Dropped with the process snapshot. */
  private ideNameByPid = new Map<number, string | null>();
  /** Windows: session pids whose parent chain is not in the snapshot yet. */
  private ancestryPendingPids = new Set<number>();
  private processSnapshotScheduled = false;
  private gitAheadInFlight = false;
  /** Per session: timestamp of the newest message already scanned for view markers. */
  private viewMarkerSeen = new Map<string, number>();
  private clearLifecycle = new ClearLifecycleManager();
  getPendingClearSessions(): string[] { return this.clearLifecycle.getInFlightSessions(); }
  /** Force-clear inFlight state for a session (recovery path when /clear got
   *  marked but the replacement transcript never arrived). Returns true if a
   *  flag was actually cleared. */
  forceCompleteClear(sessionId: string): boolean {
    const had = this.clearLifecycle.isInFlight(sessionId);
    this.clearLifecycle.completeReplacement(sessionId);
    if (had) this.refreshTranscript(sessionId);
    return had;
  }
  /**
   * Legacy colors.json is migrated into sessionStore on boot. The single source
   * of truth for per-lineage color is `OverlordSession.color` (one file per ovrId
   * under `~/.claude/overlord/overlord-sessions/`). There is no in-memory cache —
   * `sessionColorByOvrId` looks it up through `sessionStore` on demand.
   */
  private readonly legacyColorsFile = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../data/colors.json');
  /** Timestamp of last PTY output per session — used to override stale 'waiting' state. */
  private lastPtyActivityAt = new Map<string, number>();
  /** Suppress 'waiting' → 'working' promotion until this timestamp. Used after cycle-permission-mode
   *  injection so the TUI status-bar redraw doesn't briefly flip the chip to WORKING. */
  private suppressPromoteUntil = new Map<string, number>();
  /** Bridge sessions forced to 'working' state — persists until explicitly cleared. */
  private bridgeActiveOverride = new Set<string>();
  /** Timestamp when pending PTY input started (user typing without Enter) — cleared on Enter. */
  private ptyInputPendingSince = new Map<string, number>();
  /** Stable ovrId → current active claudeSessionId. Updated by transferSessionState. */
  private sessionsByOvrId = new Map<string, string>();
  readonly bridgePath: string;
  private gitWatcher: GitWatcher;
  private prCache: PrCache;
  private prHistoryStore: PrHistoryStore;
  private prMetaCache: PrMetaCache;
  private gitAheadCache = new Map<string, { ahead: number; behind: number; upstream: string | null; dirty: number; fetchedAt: number | null; cachedAt: number }>();
  private gitAheadTimer: ReturnType<typeof setInterval> | null = null;
  private archivePrTimer: ReturnType<typeof setInterval> | null = null;
  private archivePrBootTimer: ReturnType<typeof setTimeout> | null = null;
  /** Injected from index.ts after construction — reports whether an ovrId has a live PTY in `ovrToPty`.
   *  Stamped into every snapshot so the client can tell "embedded + live" from "embedded + orphan". */
  private hasLivePtyFn: (ovrId: string) => boolean = () => false;
  setHasLivePtyFn(fn: (ovrId: string) => boolean): void { this.hasLivePtyFn = fn; }

  private ovrIdReservation = new OvrIdReservation();

  private generateOvrId(): string { return this.ovrIdReservation.generate(); }
  mintReservedOvrId(marker: string): string { return this.ovrIdReservation.mint(marker); }

  /** Re-read progress cards after an out-of-band change (POST /api/progress). */
  refreshProgressCards(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.backgroundProgress = getProgressCards(sessionId);
    this.onChange();
  }
  reserveOvrIdForMarker(marker: string, ovrId: string): void { this.ovrIdReservation.reserveForMarker(marker, ovrId); }
  consumeReservedOvrIdForMarker(marker: string): string | undefined { return this.ovrIdReservation.consumeByMarker(marker); }
  reserveOvrIdForPid(pid: number, ovrId: string): void { this.ovrIdReservation.reserveForPid(pid, ovrId); }
  consumeReservedOvrIdForPid(pid: number): string | undefined { return this.ovrIdReservation.consumeByPid(pid); }

  /** Return the active session for a given overlordId. */
  getActiveClaudeByOvr(ovrId: string): Session | undefined {
    const claudeId = this.sessionsByOvrId.get(ovrId);
    return claudeId ? this.sessions.get(claudeId) : undefined;
  }

  /**
   * Re-key a live session onto an existing overlordId, dropping its previous
   * ovrId→sid mapping. Used when an unmarked `--fork-session` fork must adopt the
   * PTY's stable ovrId so the client's ovrId-keyed selection survives the swap.
   * Returns the ovrId the session previously held (caller may purge its throwaway
   * OverlordSession record).
   */
  adoptOverlordId(sessionId: string, targetOvrId: string): string | undefined {
    const s = this.sessions.get(sessionId);
    if (!s) return undefined;
    const prev = s.overlordId;
    if (prev === targetOvrId) return prev;
    if (prev && this.sessionsByOvrId.get(prev) === sessionId) {
      this.sessionsByOvrId.delete(prev);
    }
    s.overlordId = targetOvrId;
    this.sessionsByOvrId.set(targetOvrId, sessionId);
    return prev;
  }

  /** Drop a throwaway OverlordSession record (e.g. the fresh ovrId a fork minted
   *  before it adopted the PTY's stable ovrId). No-op if still referenced. */
  dropOvrRecord(ovrId: string): void {
    for (const s of this.sessions.values()) {
      if (s.overlordId === ovrId) return; // still in use — keep it
    }
    sessionStore.remove(ovrId);
  }

  /** OS pid → ptyId of the live PTY we spawned with it. Set once at boot. */
  private ptyIdForPid: (pid: number) => string | undefined = () => undefined;
  setPtyPidLookup(lookup: (pid: number) => string | undefined): void { this.ptyIdForPid = lookup; }

  constructor(onChange: () => void) {
    this.bridgePath = getBridgePath();
    this.onChangeCallback = onChange;
    this.gitWatcher = new GitWatcher(() => this.onChange());
    this.prHistoryStore = new PrHistoryStore();
    this.prCache = new PrCache(() => this.onChange(), this.prHistoryStore);
    this.prMetaCache = new PrMetaCache(() => this.onChange(), this.prHistoryStore);
    // 30s, not 15s: the sweep is now one cheap spawn per room, and the ahead-count
    // is an advisory badge. Halving the cadence halves what is left of its cost.
    this.gitAheadTimer = setInterval(() => { void this.refreshGitAheadCache(); }, 30_000);
    // Hourly background refresh of non-merged pr-history entries (a live room's
    // checked-out branch is skipped — it polls on the 15-min HIT TTL). Non-destructive + REST-only +
    // gated by env, so default-ON is acceptable. First run is delayed off boot.
    if (process.env.OVERLORD_ARCHIVE_PR_REFRESH !== '0' && process.env.OVERLORD_ARCHIVE_PR_REFRESH !== 'false') {
      this.archivePrBootTimer = setTimeout(() => { void this.refreshArchivedPrs(); }, 90_000);
      this.archivePrBootTimer.unref?.();
      this.archivePrTimer = setInterval(() => { void this.refreshArchivedPrs(); }, 60 * 60 * 1000);
      this.archivePrTimer.unref?.();
    }
    this.migrateLegacyColors();
    migrateKnownSessions();
    // migratePendingResumes(); // in-progress — symbol not imported, crashes boot
    migrateDeletedSessions();
    this.hydrateAllActiveSessions();
    // Clear stale replacedBy pointers (self-ref + orphan-successor). Both
    // would otherwise permanently hide an active session from the snapshot.
    const scrub = scrubReplacedBy();
    if (scrub.selfRef.length + scrub.orphanSuccessor.length > 0) {
      console.log(`[boot] scrubReplacedBy: self-ref=${scrub.selfRef.length} orphan-successor=${scrub.orphanSuccessor.length}`);
    }
    this.refreshProcessSnapshot(); // one OS call, populates parentPidCache for all processes
    this.migrateLegacyBridgeRegistry();
    this.hydratePendingResumesFromSessionStore();
    void this.refreshGitAheadCache();
    this.logBootSummary();
    this.logSidCollisions();
  }

  /** Refresh the full process snapshot (one OS call). */
  private refreshProcessSnapshot(): void {
    this.processSnapshot = getAllProcessInfo();
    this.processSnapshotAge = Date.now();
    // Both are derived from the snapshot's parent chains — a fresh snapshot
    // invalidates them, and dropping them here bounds their growth.
    this.processInfoMisses.clear();
    this.ideNameByPid.clear();
  }

  /** Sweep the ahead-count across the rooms that have a live session. Serial by
   *  design — a parallel fan-out would spawn one git per repo at once.
   *
   *  Re-entrancy guard: this is `async` but is driven by a bare 30s setInterval,
   *  so a slow sweep would otherwise overrun its own interval and the next one
   *  would start on top of it, stacking blocking `posix_spawn` calls on the event
   *  loop. Skip the tick instead — the cache is advisory and the next tick is 30s
   *  away.
   *
   *  Cost history: this used to call the full `readGitStatus` (8–10 spawns per
   *  room, including a whole-working-tree `--untracked-files=all` walk). At ~12
   *  live rooms that was ~110 spawns per sweep and 10.9% of server CPU sitting in
   *  `posix_spawn` on the main thread — the dominant cause of embedded-PTY stalls.
   *  It now calls `readGitAhead` (one spawn, header-only) and yields between rooms. */
  private async refreshGitAheadCache(): Promise<void> {
    if (this.gitAheadInFlight) return;
    this.gitAheadInFlight = true;
    try {
      this.rememberWorktreeBases();
      // Closed sessions don't need a live ahead-count on a 15s cadence, and they
      // outnumber live ones ~20:1 on a long-running server. Sweep live rooms only.
      const cwds = new Set<string>();
      for (const session of this.sessions.values()) {
        if (session.cwd && session.state !== 'closed') cwds.add(this.roomCwdOf(session));
      }
      for (const cwd of cwds) {
        // Yield between rooms. `execFile` is async but `posix_spawn` itself runs
        // on the main thread, so an unyielded sweep holds the loop across every
        // fork and PTY output stalls for the whole sweep.
        await new Promise<void>(resolve => setImmediate(resolve));
        try {
          // readGitAhead, not readGitStatus: one spawn instead of 8–10, and no
          // `--untracked-files=all` working-tree walk. The PR cache is warmed by
          // getSnapshot's per-room `prCache.get()` on every tick, so dropping the
          // warm-up that came with readGitStatus costs nothing.
          const status = await readGitAhead(cwd);
          if (status) {
            this.gitAheadCache.set(cwd, { ahead: status.ahead, behind: status.behind, upstream: status.upstream, dirty: status.dirty, fetchedAt: readLastFetch(cwd), cachedAt: Date.now() });
          }
        } catch {
          // ignore — stale cache entry stays
        }
      }
    } finally {
      this.gitAheadInFlight = false;
    }
  }

  /** Folder of the room a session is shown in. */
  private roomCwdOf(session: Session): string {
    return sessionRoomCwd(sessionStore.getByOverlordId(session.overlordId) ?? session);
  }

  /** Save the repo's main folder on every session that runs in a worktree, while
   *  the worktree still exists to tell. */
  private rememberWorktreeBases(): void {
    for (const s of this.sessions.values()) {
      const rec = sessionStore.getByOverlordId(s.overlordId);
      const base = rec?.cwd ? worktreeMainFolder(rec.cwd) : undefined;
      if (rec && base && rec.worktreeBase !== base) sessionStore.patch(rec.overlordId, { worktreeBase: base });
    }
  }

  /** Each room folder with a live/hydrated session, mapped to its checked-out branch —
   *  the one branch per room that `prCache` keeps fresh on the 15-min TTL.
   *  Used to skip exactly that branch in the hourly refresh (no double-poll). */
  private liveRoomBranches(): Map<string, string | undefined> {
    const out = new Map<string, string | undefined>();
    for (const session of this.sessions.values()) {
      if (!session.cwd) continue;
      const cwd = this.roomCwdOf(session);
      out.set(cwd, this.gitWatcher.getBranch(cwd));
    }
    return out;
  }

  /** Build the hourly PR-history refresh worklist: every (cwd, branch) from
   *  pr-history whose last-known state is not yet MERGED (terminal), minus the
   *  branch an active room live-polls. Deduped by cwd+branch. Pure — no I/O
   *  beyond the in-memory/disk-backed stores it reads. Extracted for unit testing. */
  computeArchivedPrRefreshTargets(): Array<{ cwd: string; branch: string }> {
    const allCwds = new Set<string>();
    for (const rec of sessionStore.listAll()) {
      if (rec.cwd) allCwds.add(rec.cwd).add(sessionRoomCwd(rec));
    }
    return selectArchivedPrTargets(
      this.liveRoomBranches(),
      allCwds,
      cwd => this.prHistoryStore.list(cwd),
    );
  }

  /** Hourly job: refresh PR state for every pr-history entry not yet merged
   *  (archived rooms and older branches of active rooms). Sequenced with a small gap so we never burst `gh` forks on a
   *  loaded machine. Each refresh records fresh state into prHistoryStore. */
  private async refreshArchivedPrs(): Promise<void> {
    const targets = this.computeArchivedPrRefreshTargets();
    if (targets.length === 0) return;
    for (const { cwd, branch } of targets) {
      try {
        await this.prCache.refreshForHistory(cwd, branch);
      } catch {
        // ignore — error is cached on the entry; next hour retries
      }
      await new Promise<void>(r => setTimeout(r, 250)); // throttle gh forks
    }
  }

  private onChange(): void {
    if (this.onChangePending) return;
    this.onChangePending = true;
    // Throttle to 5Hz. setImmediate coalesces only within one event-loop tick;
    // a 200ms timer coalesces transcript changes, PTY output, classify hits,
    // etc. across many ticks. With N=20+ sessions the snapshot can be 100KB+ —
    // bunching broadcasts frees the WS pipe and event loop for PTY data streams
    // during session resume. UI feels live at 5Hz; raising further hurts
    // perceived responsiveness on state transitions.
    setTimeout(() => {
      this.onChangePending = false;
      if (this.broadcastSuppressed) return;
      this.onChangeCallback();
    }, 200);
  }

  /** Suppress snapshot broadcasts. Call resumeBroadcast() when done to fire one consolidated snapshot. */
  suppressBroadcast(): void {
    this.broadcastSuppressed = true;
  }

  resumeBroadcast(): void {
    this.broadcastSuppressed = false;
    this.onChange();
  }

  /** Rebuild the in-memory pendingResumes map from sessionStore on boot.
   *  Source of truth is `OverlordSession.pendingResume`. Expired entries are
   *  cleared on the OverlordSession and skipped. */
  private hydratePendingResumesFromSessionStore(): void {
    const { expiredOvrIds } = this.resumeTracker.hydrate(sessionStore.listActive());
    for (const ovrId of expiredOvrIds) {
      sessionStore.patch(ovrId, { pendingResume: undefined });
    }
  }

  /** Clear a pendingResume entry from the in-memory map and the OverlordSession. */
  private clearPendingResume(cwd: string): void {
    const cleared = this.resumeTracker.clearResume(cwd);
    if (!cleared) return;
    const ovrId = sessionStore.resolveOverlordIdAny(cleared);
    if (ovrId) sessionStore.patch(ovrId, { pendingResume: undefined });
  }

  /** Backfill bridgePipeName from the legacy `overlord-bridge-registry.json`
   *  for hydrated bridge sessions that lack it. Patches the OverlordSession too
   *  so the value survives subsequent restarts without the legacy file. */
  private migrateLegacyBridgeRegistry(): void {
    try {
      const registryPath = path.join(os.tmpdir(), 'overlord-bridge-registry.json');
      if (!fs.existsSync(registryPath)) return;
      const oldRegistry = JSON.parse(fs.readFileSync(registryPath, 'utf8')) as Record<string, string>;
      let migrated = false;
      for (const [sessionId, pipeName] of Object.entries(oldRegistry)) {
        const session = this.sessions.get(sessionId);
        if (session && session.sessionType === 'bridge' && !session.bridgePipeName && pipeName) {
          session.bridgePipeName = pipeName;
          if (session.overlordId) sessionStore.patch(session.overlordId, { bridgePipeName: pipeName });
          migrated = true;
        }
      }
      if (migrated) console.log('[stateManager] migrated bridge pipe names from old registry');
    } catch { /* ignore */ }
  }

  /**
   * Detect /clear that happened while the server was down.
   * Compares known sessions' stored sessionId with the actual session file (keyed by PID).
   * If the PID file has a different sessionId, a /clear occurred — transfer state to the new session.
   * Must be called AFTER sessionWatcher.start() has loaded all session files via addOrUpdate.
   */
  detectClearOnStartup(): void {
    const sessionsDir = path.join(os.homedir(), '.claude', 'sessions');
    for (const [oldSessionId, session] of this.sessions) {
      if (session.pid <= 0 || session.state === 'closed') continue;
      if (session.replacedBy) continue;
      // Read the actual session file for this PID
      const filePath = path.join(sessionsDir, `${session.pid}.json`);
      try {
        if (!fs.existsSync(filePath)) continue;
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const currentSessionId = raw.sessionId as string;
        if (!currentSessionId || currentSessionId === oldSessionId) continue;
        if (this.isDeleted(currentSessionId)) continue;
        // The PID file has a different sessionId — /clear happened while we were down
        const newSession = this.sessions.get(currentSessionId);
        if (!newSession) continue; // new session not yet registered (shouldn't happen after sessionWatcher.start)
        console.log(`[clear:startup] PID ${session.pid} changed: ${oldSessionId.slice(0, 8)} → ${currentSessionId.slice(0, 8)}`);
        this.transferSessionState(oldSessionId, currentSessionId);
        // Mark old session as replaced. The OS rewrites {pid}.json in place so
        // the old sid will not reappear in the file scan; no tombstone needed.
        const old = this.sessions.get(oldSessionId);
        if (old) old.state = 'closed';
        this.onChange();
      } catch { /* ignore read errors */ }
    }
  }

  isDeleted(sessionId: string): boolean {
    const expiry = this.recentlyDeletedSids.get(sessionId);
    if (expiry === undefined) return false;
    if (Date.now() >= expiry) {
      this.recentlyDeletedSids.delete(sessionId);
      return false;
    }
    return true;
  }

  undelete(sessionId: string): void {
    this.recentlyDeletedSids.delete(sessionId);
  }

  markDeleted(sessionId: string): void {
    this.recentlyDeletedSids.set(sessionId, Date.now() + StateManager.DELETED_SID_TTL_MS);
    const deletedSession = this.sessions.get(sessionId);
    clearSessionCaches(sessionId, deletedSession?.transcriptPath, deletedSession?.cwd);
    // Color lives on OverlordSession now; removing the lineage record via
    // sessionStore drops its color with it.
    this.sessions.delete(sessionId);
    this.onChange();
  }


  trackPendingResume(cwd: string, resumeSessionId: string): void {
    const { key, ts } = this.resumeTracker.trackResume(cwd, resumeSessionId);
    sessionStore.patchBySessionId(resumeSessionId, {
      pendingResume: { cwd: key, at: ts },
    });
  }

  trackPendingResumeByMarker(ptyId: string, resumeSessionId: string): void {
    this.resumeTracker.trackResumeByMarker(ptyId, resumeSessionId);
  }

  consumePendingResumeByMarker(ptyId: string): string | undefined {
    return this.resumeTracker.consumeResumeByMarker(ptyId);
  }

  /** Non-consuming marker peek — used by the skip-interim guard. */
  peekPendingResumeByMarker(ptyId: string): string | undefined {
    return this.resumeTracker.peekResumeByMarker(ptyId);
  }

  // Initial prompt queued at spawn time, keyed by the PTY marker (never cwd —
  // concurrent same-cwd spawns must not collide). Fired once the freshly
  // spawned PTY produces output (ptyEvents output handler).
  private pendingInitialPromptByMarker = new Map<string, { text: string; at: number }>();
  private static readonly INITIAL_PROMPT_TTL_MS = 120_000;

  trackPendingInitialPrompt(ptySessionId: string, text: string): void {
    this.pendingInitialPromptByMarker.set(ptySessionId, { text, at: Date.now() });
  }

  /** One-shot read: returns the queued prompt and removes it. Stale entries
   * (older than the TTL — spawn never produced output) are dropped, not fired. */
  takePendingInitialPrompt(ptySessionId: string): string | undefined {
    const e = this.pendingInitialPromptByMarker.get(ptySessionId);
    if (!e) return undefined;
    this.pendingInitialPromptByMarker.delete(ptySessionId);
    if (Date.now() - e.at > StateManager.INITIAL_PROMPT_TTL_MS) return undefined;
    return e.text;
  }

  // Avatar icon chosen at spawn time, keyed by the pre-minted ovrId. Applied in
  // addOrUpdate the moment the live session adopts that ovrId — before the
  // snapshot goes out, so the client never draws the default glyph first.
  private pendingSpawnIcons = new PendingSpawnIcons();

  trackPendingSpawnIcon(ovrId: string, icon: WorkerIcon): void {
    this.pendingSpawnIcons.track(ovrId, icon);
  }

  /** Drop a queued spawn icon (PTY spawn failed, or the icon has been persisted). */
  clearPendingSpawnIcon(ovrId: string): void {
    this.pendingSpawnIcons.clear(ovrId);
  }

  // `--name` given at spawn, keyed like the icon. claude's first `{pid}.json`
  // can lack `name` (or never appear), which used to leave the record nameless.
  private pendingSpawnNames = new PendingSpawnNames();
  private pendingSpawnMetadata = new PendingSpawnValues<Partial<OverlordSession>>();

  trackPendingSpawnMetadata(ovrId: string, metadata: Partial<OverlordSession>): void {
    this.pendingSpawnMetadata.track(ovrId, metadata);
  }

  clearPendingSpawnMetadata(ovrId: string): void {
    this.pendingSpawnMetadata.clear(ovrId);
  }

  trackPendingSpawnName(ovrId: string, name: string): void {
    this.pendingSpawnNames.track(ovrId, name);
  }

  clearPendingSpawnName(ovrId: string): void {
    this.pendingSpawnNames.clear(ovrId);
  }

  hasPendingResume(cwd: string): boolean {
    return this.resumeTracker.hasResume(cwd);
  }

  getPendingResumeTarget(cwd: string): string | undefined {
    return this.resumeTracker.getResumeTarget(cwd);
  }

  trackPendingPtySpawn(cwd: string, ptySessionId?: string): void {
    const { staleResumeCleared } = this.resumeTracker.trackPtySpawn(cwd, ptySessionId);
    // A fresh spawn in this cwd invalidates any stale pendingResume
    // that was never consumed — it can no longer belong to this PTY.
    if (staleResumeCleared) {
      const ovrId = sessionStore.resolveOverlordIdAny(staleResumeCleared);
      if (ovrId) sessionStore.patch(ovrId, { pendingResume: undefined });
    }
  }

  addOrUpdate(raw: RawSession): { isNewWaiting: boolean; lastMessage?: string } {
    const { pid, sessionId, cwd } = raw;

    // Skip sessions that were explicitly deleted by the user
    if (this.isDeleted(sessionId)) {
      return { isNewWaiting: false };
    }

    const existingSession = this.sessions.get(sessionId);

    // Guard against "session stealing": when two PTYs `--resume` the same
    // parent sessionId concurrently, the second PTY's {pid}.json transiently
    // reports the parent sid with a different pid/startedAt. Without a guard
    // the existing entry's pid would be overwritten, later causing
    // findSessionByPid to false-match and transferSessionState to steal the
    // ovrId.
    //
    // We only block when the existing session is STILL LIVE (not closed) —
    // a closed session being resumed is legitimate: the new PTY replaces
    // the dead process and keeps the lineage. Willow/Isolde are both live
    // and hit this block; a user clicking "Resume" on a closed session does
    // not.
    if (
      existingSession &&
      existingSession.state !== 'closed' &&
      existingSession.pid > 0 &&
      pid > 0 &&
      existingSession.pid !== pid &&
      existingSession.startedAt !== raw.startedAt
    ) {
      console.log(
        `[stateManager] rejecting conflicting update for ${sessionId.slice(0, 8)}: ` +
        `existing pid=${existingSession.pid} startedAt=${existingSession.startedAt} (live), ` +
        `incoming pid=${pid} startedAt=${raw.startedAt} — likely concurrent --resume`
      );
      return { isNewWaiting: false };
    }

    // Extract the ptyId marker from raw.name (format: `[name]___OVR:<ptyId>`).
    // Used to distinguish fresh PTY spawns from resumes so the cwd-keyed
    // pendingResumes lookup below doesn't contaminate a fresh session with a
    // stale resume entry from the same cwd. The marker is NOT consumed —
    // a single PTY can trigger multiple addOrUpdate calls (initial add plus
    // subsequent changed events) and all of them must see the flag.
    // Claude writes {pid}.json before it fills in `name`; until then the pid says
    // which PTY this is. Never guess by cwd while several spawns are in flight.
    const pidMarker = raw.pid > 0 && !raw.name?.includes('___OVR:') ? this.ptyIdForPid(raw.pid) : undefined;
    const markerMatch = raw.name?.includes('___OVR:') ? raw.name.split('___OVR:')[1] : pidMarker;
    const isFreshSpawn = markerMatch !== undefined && this.resumeTracker.isFreshSpawn(markerMatch);

    // Check for a pending resume: if this session was just resumed from another, link them.
    // Resolved early so the transcript fallback below can use it.
    let resumedFrom: string | undefined;
    if (existingSession?.resumedFrom) {
      resumedFrom = existingSession.resumedFrom;
    } else if (!isFreshSpawn) {
      // Marker-keyed lookup first: each resume spawn has its own ___OVR:<ptyId>
      // so concurrent resumes in the same cwd each find their own parent.
      if (markerMatch) {
        const byMarker = this.consumePendingResumeByMarker(markerMatch);
        if (byMarker) resumedFrom = byMarker;
      }
      if (!resumedFrom) {
        const target = this.resumeTracker.getResumeTarget(cwd);
        if (target) {
          resumedFrom = target;
          this.clearPendingResume(cwd);
        }
      }
    }
    // Guard against self-loop: when `--resume X` keeps the same sessionId
    // (Claude takes over the parent sid), the pending resume target equals
    // the incoming sid. Leaving resumedFrom === sessionId breaks transcript
    // fallback resolution and persists a broken record to sessionStore.
    if (resumedFrom === sessionId) resumedFrom = undefined;

    // Read transcript — own first, then fall back to resumed-from (for --resume which appends to parent)
    const transcriptPath = raw.transcriptPath ?? resolveTranscriptPath({
      cwd,
      sessionId,
      resumedFrom,
      transcriptPath: existingSession?.transcriptPath,
      provider: existingSession?.provider ?? raw.provider,
    });

    const transcript = transcriptPath ? readTranscriptState(transcriptPath) : undefined;
    const slug = transcriptPath ? readSlug(transcriptPath) : undefined;

    // No transcript yet (nothing typed so far): a record loaded as closed says
    // nothing about the process that now reports in under its sid.
    const knownState = existingSession?.state === 'closed' && pid > 0 && existingSession.pid !== pid
      ? undefined : existingSession?.state;
    let transcriptState = transcript?.state ?? knownState ?? 'waiting';
    // An open turn belongs to the process that was running it. One killed
    // mid-turn (a restart) leaves the turn open in the transcript for good; the
    // resumed process starts idle and must not show as working.
    const turnOpenSince = (transcript as { turnOpenSince?: number } | undefined)?.turnOpenSince;
    if (transcriptState === 'working' && turnOpenSince !== undefined && raw.startedAt && turnOpenSince < raw.startedAt - 5000) {
      transcriptState = 'waiting';
    }
    // If transcript says 'waiting' but PTY was active within the last 5s, the session is still
    // working — transcript just hasn't been updated yet (e.g. between tool calls).
    // Only apply this override when a transcript exists; new sessions with no transcript
    // should start as 'waiting' even though the PTY emits an initial prompt.
    const lastPtyAt = this.lastPtyActivityAt.get(sessionId);
    const ptyIsRecent = lastPtyAt != null && Date.now() - lastPtyAt < 5000;
    const bridgeActive = this.bridgeActiveOverride.has(sessionId);
    // Also require the transcript to have at least one activity item — a brand-new
    // session (transcript file exists but empty) should stay 'waiting' even though
    // the bridge/PTY emits output during Claude Code's own startup screen.
    const hasMessages = transcript?.activityFeed !== undefined;
    const state: WorkerState = (transcriptState === 'waiting' && (ptyIsRecent || bridgeActive) && transcript !== undefined && hasMessages) ? 'working' : transcriptState;
    const lastActivity = transcript?.lastActivity ?? new Date().toISOString();
    let rawName = raw.name?.includes('___OVR:') ? raw.name.split('___OVR:')[0] : raw.name;
    // Also strip bridge marker (___BRG:xxx) from display name
    const bridgeMarker = raw.name?.includes('___BRG:') ? raw.name.split('___BRG:')[1] : undefined;
    if (rawName?.includes('___BRG:')) rawName = rawName.split('___BRG:')[0];
    // Extract OVR marker (the value after ___OVR:, before any ___BRG:). Used both
    // for marker-based linking AND for adopting a pre-reserved ovrId minted by
    // the spawn site (see mintReservedOvrId). The marker may be a legacy pty-XXX
    // (still emitted by un-migrated spawn paths) or a fresh ovr-XXX (post-refactor).
    const ovrMarker = (() => {
      if (!raw.name?.includes('___OVR:')) return pidMarker;
      const after = raw.name.split('___OVR:')[1] ?? '';
      return after.split('___BRG:')[0] || undefined;
    })();
    // Resolve overlordId now (was previously below) so we can consult sessionStore
    // — the canonical source for proposedName — before falling back to rawName.
    // raw.name from {pid}.json is set at spawn time and never updated; if it
    // wins over the stored name, sentinel renames and user renames get
    // clobbered on every sessionWatcher tick (see OV Nell drift repro).
    // Consult sessionStore by sid first — its index covers `lineage.history`,
    // so any sid Overlord has ever attached reattaches to its owning record
    // instead of minting a duplicate ovr (repro: lineage advances past sid X,
    // a later transcript event for X spawns a fresh ovr for the same sid).
    // Also: bridge sessions carry `___BRG:<originalSid>` — when a bridged
    // claude reconnects with a fresh sid, the marker still names the
    // original; route the new sid into the original's lineage by ovrId
    // (otherwise we get duplicate Linden-style twin records).
    const resolvedOverlordId = existingSession?.overlordId
      ?? sessionStore.resolveOverlordId(sessionId)
      ?? (bridgeMarker ? sessionStore.resolveOverlordId(bridgeMarker) : undefined)
      // Adopt a pre-reserved ovrId minted at PTY spawn time. The marker
      // ___OVR:<ovrId> embedded in the spawn's --name flag carries the
      // reservation key. Consume on first match so subsequent matches mint fresh.
      ?? (ovrMarker ? this.consumeReservedOvrIdForMarker(ovrMarker) : undefined)
      // cwd-based fallback: session file arrived before --name was written
      // and the pid is not a known PTY pid (a wrapper process). Only when a
      // single spawn in this cwd is still waiting for its session.
      ?? (() => {
        if (ovrMarker) return undefined;
        const ptyId = this.resumeTracker.getSolePtyIdForCwd(cwd, id => this.ovrIdReservation.hasMarker(id));
        return ptyId ? this.consumeReservedOvrIdForMarker(ptyId) : undefined;
      })()
      ?? (resumedFrom
        ? (sessionStore.resolveOverlordId(resumedFrom) ?? this.sessions.get(resumedFrom)?.overlordId)
        : undefined)
      // Last resort before mint: PID-keyed reservation. Set by auto-resume
      // when claude --resume drops the --name marker on the floor and we
      // need a way to re-attach the new sid to its lineage.
      ?? (raw.pid ? this.consumeReservedOvrIdForPid(raw.pid) : undefined);
    // A managed-provider record (codex/opencode) owns exactly the ids its own
    // spawn minted. Every resolution step above is a heuristic — cwd, pid, name
    // marker — and a Claude sid landing on one of them would attach itself to
    // the codex lineage as a 'clear', hijacking the record and blanking its
    // conversation. Reject unless the sid is already part of that lineage.
    const resolvedRecord = resolvedOverlordId ? sessionStore.getByOverlordId(resolvedOverlordId) : undefined;
    const hijacksManagedProvider = resolvedRecord
      && isManagedProvider(resolvedRecord.provider)
      && raw.provider !== resolvedRecord.provider
      && !resolvedRecord.lineage.history.some(h => h.sessionId === sessionId);
    if (hijacksManagedProvider) {
      console.warn(`[stateManager] refusing to attach ${sessionId.slice(0, 8)} to ${resolvedRecord.provider} record ${resolvedOverlordId}`);
    }
    const ovrIdForSession = hijacksManagedProvider ? undefined : resolvedOverlordId;
    const stored = ovrIdForSession ? sessionStore.getByOverlordId(ovrIdForSession) : undefined;
    const storedName = stored?.proposedName?.startsWith('<local-command-caveat')
      ? undefined
      : stored?.proposedName;
    const existingName = existingSession?.proposedName?.startsWith('<local-command-caveat')
      ? undefined
      : existingSession?.proposedName;
    // Inherit the resumed-from session's name BEFORE falling back to rawName.
    // On boot, a /clear-driven new sid Y can land in addOrUpdate before the
    // sessionStore index merges Y into the hydrated lineage. storedName is then
    // undefined (resolveOverlordId misses Y), existingName is undefined (Y is
    // new in-memory), and the chain would drop to `rawName` — typically the
    // raw `--name` flag (slug/marker). The UI shows the slug for one tick,
    // then the real name once the lineage merge lands. Pulling from the
    // resumed-from session keeps the visible name stable across the merge.
    const resumedFromName = resumedFrom
      ? (this.sessions.get(resumedFrom)?.proposedName ?? sessionStore.getBySessionId(resumedFrom)?.proposedName)
      : undefined;
    // Peeked, not consumed — cleared below once persisted (same as spawnIcon).
    const spawnName = ovrIdForSession ? this.pendingSpawnNames.peek(ovrIdForSession) : undefined;
    const resolvedName = storedName
      ?? existingName
      ?? spawnName
      ?? resumedFromName
      ?? (rawName || undefined)
      ?? (transcriptPath ? readProposedName(sessionId, transcriptPath) : undefined);
    // Strip <local-command-caveat> prefix — treat it as no name so transferName can override
    const proposedName = resolvedName?.startsWith('<local-command-caveat') ? undefined : resolvedName;

    // Cached head-read — a Map lookup after the first tick.
    const teammate = transcriptPath ? readTeammate(sessionId, transcriptPath) : undefined;

    const subagents = readSubagents(cwd, sessionId, transcriptPath);
    // Color resolution deferred until after overlordId is computed below
    let color = this.sessionColor(sessionId);
    const ideInfo = this.readIdeInfo(cwd);
    const ancestryPending = raw.pid > 0 && this.isAncestryPending(raw.pid);
    if (ancestryPending) this.requestProcessSnapshot(raw.pid);
    // Only tag as IDE if the session process is actually a child of the IDE process
    const isIdeSession = ideInfo != null && raw.pid > 0 && this.isChildOfIde(raw.pid, ideInfo.idePid);
    const ideName = isIdeSession
      ? ideInfo.name
      : (raw.pid > 0 ? this.detectIdeFromProcessChain(raw.pid) : undefined);

    const isNew = !this.sessions.has(sessionId);

    // Determine session type only on first creation; preserve it on subsequent updates.
    let sessionType: Session['sessionType'];
    if (isNew) {
      // Prefer ptyId-keyed lookup when the ___OVR:<ptyId> marker is present —
      // each spawn has its own ptyId, so concurrent spawns in the same cwd
      // each get their own match. Cwd fallback retained for boot auto-resume
      // paths where the marker can be lost.
      const isFreshByMarker = ovrMarker
        ? this.resumeTracker.isFreshSpawn(ovrMarker)
        : false;
      const pendingTsByCwd = isFreshByMarker
        ? undefined
        : this.resumeTracker.getPtySpawnTs(cwd);
      // On Windows, process-tree traversal (isSpawnedByOverlord) is unreliable —
      // skip it there and rely on cwd + 5s timing alone. On macOS/Linux the check
      // is accurate and adds an extra guard against false positives.
      const isFreshByCwd = pendingTsByCwd != null
        && Date.now() - pendingTsByCwd < 5000
        && (process.platform === 'win32' || raw.pid === 0 || this.isSpawnedByOverlord(raw.pid));

      if (isFreshByMarker || isFreshByCwd) {
        sessionType = 'embedded';
        if (isFreshByMarker) this.resumeTracker.consumeFreshSpawn(ovrMarker!);
        else this.resumeTracker.consumePtySpawn(cwd);
      } else if (ovrMarker) {
        // Session name contains ___OVR:<marker> — it was definitively spawned by Overlord,
        // even if the server restarted and the freshPtySpawns map is now empty.
        // The marker is the authoritative proof of embedded origin.
        sessionType = 'embedded';
      } else if (resumedFrom) {
        // Resumed via /clear or other detection — inherit the old session's sessionType
        const origSession = this.sessions.get(resumedFrom);
        sessionType = origSession?.sessionType ?? 'plain';
      } else if (isIdeSession) {
        sessionType = 'ide';
      } else {
        sessionType = 'plain';
      }
    } else {
      const hasPendingPty = this.resumeTracker.hasPtySpawn(cwd) || this.hasPendingResume(cwd);
      const pidChanged = raw.pid > 0 && existingSession!.pid > 0 && raw.pid !== existingSession!.pid;
      const wasClosedNowActive = existingSession!.state === 'closed' && state !== 'closed';
      // Re-evaluate sessionType if the PID changed (session was resumed in a new process)
      // or if a closed embedded session became active again without a pending PTY spawn.
      const wasEmbeddedSession = existingSession!.sessionType === 'embedded';
      if (!hasPendingPty && (pidChanged || wasClosedNowActive) && wasEmbeddedSession) {
        // Re-check if this process is still Overlord-spawned; if not, correct the label.
        // But never downgrade while a live PTY is still linked — the PTY link is the
        // authoritative signal that this is an embedded session.
        const hasLivePty = ovrIdForSession ? this.hasLivePtyFn(ovrIdForSession) : false;
        // Unknown ancestry keeps the label; applyProcessSnapshot re-checks it.
        const stillOverlord = hasLivePty || ancestryPending || (raw.pid > 0 && this.isSpawnedByOverlord(raw.pid));
        if (!stillOverlord) {
          sessionType = isIdeSession ? 'ide' : 'plain';
        } else {
          sessionType = existingSession!.sessionType;
        }
      } else {
        sessionType = existingSession!.sessionType;
      }
    }

    // Preserve overlordId across updates; generate once on first creation.
    // On resume, inherit the parent's ovrId so the new sessionId attaches to the
    // existing lineage rather than minting a duplicate OverlordSession record.
    // resolvedOverlordId was computed above for storedName lookup; reuse it.
    const overlordId = ovrIdForSession
      ?? this.adoptArchivedOvrId(sessionId, raw.pid)
      ?? this.generateOvrId();
    color = this.sessionColorByOvrId(overlordId);
    // Icon requested at spawn time for this (reserved) ovrId. Peeked, not
    // consumed — it is cleared below only once actually persisted, so a phantom
    // tick that skips ensureFromLive can't swallow it.
    const spawnIcon = this.pendingSpawnIcons.peek(overlordId);

    // Pin startedAt to the lineage's first-observed value, not just this sid's.
    const sideItems = existingSession?.sideItems ?? sideItemsFromRecord(sessionStore.getByOverlordId(overlordId)?.sideSummaries);
    // Auto-resume / /clear creates a fresh sid for the same lineage; matching
    // only by sessionId loses the link and lets raw.startedAt (= recent boot
    // time) win, which reorders rooms by recency on every restart. Sources, in
    // order: existing in-memory same-sid → in-memory session for resumedFrom →
    // any other in-memory session under this ovrId → persisted OverlordSession.
    const startedAt = (() => {
      if (existingSession?.startedAt) return existingSession.startedAt;
      if (resumedFrom) {
        const fromResumed = this.sessions.get(resumedFrom)?.startedAt;
        if (fromResumed) return fromResumed;
      }
      for (const s of this.sessions.values()) {
        if (s.overlordId === overlordId && s.startedAt) return s.startedAt;
      }
      const recStarted = sessionStore.getByOverlordId(overlordId)?.startedAt;
      return recStarted ?? raw.startedAt;
    })();
    // Preserve sessionHistory; initialize with first entry on creation.
    const sessionHistory: Array<{ sessionId: string; attachedAt: number }> =
      existingSession?.sessionHistory ?? [{ sessionId, attachedAt: Date.now() }];

    // Read follows conversation content, not process/TUI state. A resumed
    // terminal briefly reports working while repainting an already-read turn.
    const reviewState: ReviewState = (() => {
      const record = sessionStore.getByOverlordId(overlordId);
      const carried: ReviewState = record ? readReview(record) : existingSession?.review ? { review: existingSession.review } : loadReview(sessionId);
      const next = reviewAfterMessages(carried, transcript?.activityFeed);
      if (next.review !== carried.review || next.reviewMessageKey !== carried.reviewMessageKey) {
        saveReview(record?.lineage.currentSessionId ?? sessionId, next);
      }
      return next;
    })();

    const session: Session = {
      sessionId,
      overlordId,
      sessionHistory,
      provider: raw.provider ?? existingSession?.provider ?? 'claude',
      providerSessionId: existingSession?.providerSessionId,
      slug,
      proposedName,
      pid,
      startedAt,
      cwd,
      state,
      lastActivity,
      lastMessage: transcript?.lastMessage,
      // Muted `say` lines live only on the Session object — carry them across a
      // rebuild. Side summaries too, seeded from the record after a restart.
      activityFeed: overlayFeed(transcript?.activityFeed, existingSession?.mutedSpeechItems, sideItems),
      mutedSpeechItems: existingSession?.mutedSpeechItems,
      sideItems,
      sideTask: existingSession?.sideTask,
      model: transcript?.model,
      inputTokens: transcript?.inputTokens,
      contextWindow: transcript?.contextWindow,
      compactCount: transcript?.compactCount,
      // A PTY-detected compaction is live-only state. Claude rewrites its pid
      // file when it goes busy, which rebuilds this session mid-compaction —
      // carry the sticky flag, or the compaction shows as "Working".
      isCompacting: transcript?.isCompacting || (existingSession?.ptyCompactBaseline !== undefined && existingSession?.isCompacting) || undefined,
      compactIdle: existingSession?.compactIdle,
      ptyCompactBaseline: existingSession?.ptyCompactBaseline,
      ptyCompactBaselineAt: existingSession?.ptyCompactBaselineAt,
      ptyCompactBoundarySeen: existingSession?.ptyCompactBoundarySeen,
      ptyCompactItems: existingSession?.ptyCompactItems,
      ideName,
      sessionType,
      ...teammate,
      color,
      icon: spawnIcon ?? existingSession?.icon,
      subagents,
      resumedFrom,
      needsPermission: (() => {
        // When the screen-detected mode is locked, it represents ground truth from the
        // live TUI — prefer it over the transcript value (which lags by one user message).
        const lockActive = existingSession?.permissionModeLockedUntil != null
          && Date.now() < existingSession.permissionModeLockedUntil;
        const effectivePermMode = lockActive
          ? (existingSession?.permissionMode ?? transcript?.permissionMode)
          : (transcript?.permissionMode || existingSession?.permissionMode);
        if (effectivePermMode === 'bypassPermissions') return undefined;
        return transcript?.needsPermission || existingSession?.needsPermission;
      })(),
      permissionPromptText: transcript?.permissionPromptText || existingSession?.permissionPromptText,
      isLimitPrompt: existingSession?.isLimitPrompt,
      // Screen-grid derived, transient/live-only — carry across rebuilds (mirrors needsPermission).
      unknownCommand: existingSession?.unknownCommand,
      permissionMode: (() => {
        // If a shift+tab / cycle-endpoint detection has locked the mode, honor the lock.
        // Otherwise fall back to transcript (fresh session) or prior in-memory value.
        const lockActive = existingSession?.permissionModeLockedUntil != null
          && Date.now() < existingSession.permissionModeLockedUntil;
        if (lockActive) return existingSession?.permissionMode ?? transcript?.permissionMode;
        return transcript?.permissionMode || existingSession?.permissionMode;
      })(),
      permissionModeLockedUntil: existingSession?.permissionModeLockedUntil,
      permissionApprovedAt: existingSession?.permissionApprovedAt,
      // Transcript wins; fall back to a live screen-detected question (the transcript
      // lacks pending AskUserQuestion tool_uses until they're answered).
      pendingQuestion: transcript?.pendingQuestion ?? existingSession?.pendingQuestion ?? existingSession?.screenQuestion,
      // Screen-grid derived, transient/live-only — carry across rebuilds. Without this
      // the permissionChecker's verdict is wiped on every transcript tick, so a live
      // question flickers and `screenQuestionAbsent` never survives long enough to
      // mark a transcript-derived question stale.
      screenQuestion: existingSession?.screenQuestion,
      screenQuestionAbsent: existingSession?.screenQuestionAbsent,
      activeMonitors: transcript?.activeMonitors,
      scheduledWakeupAt: transcript?.scheduledWakeupAt,
      scheduledWakeupSetAt: transcript?.scheduledWakeupSetAt,
      scheduledWakeupReason: transcript?.scheduledWakeupReason,
      backgroundTasks: transcript?.backgroundTasks,
      // Selection and cap first (pinned lead), then the user's ↑/↓ order.
      jiraKeys: orderJiraKeys(mergeJiraKeys(
        existingSession?.jiraKeys ?? sessionStore.getByOverlordId(overlordId)?.jiraKeys,
        transcript?.jiraKeys,
        sessionStore.getByOverlordId(overlordId)?.jiraKeysDismissed,
        pinnedJiraKeys(sessionStore.getByOverlordId(overlordId)),
      ), sanitizeTicketOrder(sessionStore.getByOverlordId(overlordId)?.ticketOrder)),
      prRefsAuthored: mergeWorkRefs(
        existingSession?.prRefsAuthored ?? sessionStore.getByOverlordId(overlordId)?.prRefsAuthored,
        transcript?.prRefsAuthored,
        prRefKey,
        sessionStore.getByOverlordId(overlordId)?.prRefsDismissed,
      ),
      branches: mergeWorkRefs(
        existingSession?.branches ?? sessionStore.getByOverlordId(overlordId)?.branches,
        transcript?.branches,
        branchRefKey,
      ),
      worktreePaths: mergeWorktrees(
        existingSession?.worktreePaths ?? sessionStore.getByOverlordId(overlordId)?.worktreePaths,
        withOlderWorktrees(
          transcript?.worktreeEvents,
          existingSession?.worktreePaths ?? sessionStore.getByOverlordId(overlordId)?.worktreePaths,
          transcriptPath ?? undefined, existingSession?.cwd ?? raw.cwd,
        ),
        p => isLinkedWorktreeOf(p, existingSession?.cwd ?? raw.cwd),
      ),
      prRefs: mergePrRefs(
        existingSession?.prRefs ?? sessionStore.getByOverlordId(overlordId)?.prRefs,
        transcript?.prRefs,
        sessionStore.getByOverlordId(overlordId)?.prRefsDismissed,
        pinnedPrRefs(sessionStore.getByOverlordId(overlordId)),
        transcript?.prRefsAuthored,
      ),
      skillsUsed: mergeSkillsUsed(
        existingSession?.skillsUsed ?? sessionStore.getByOverlordId(overlordId)?.skillsUsed,
        transcript?.skillsUsed,
      ),
      voiceOverride: sessionStore.getByOverlordId(overlordId)?.voiceOverride,
      ...reviewState,
      isWorker: raw.kind === 'haiku-worker',
      bridgePipeName: existingSession?.bridgePipeName,
      bridgeMarker: existingSession?.bridgeMarker,
      ptySessionId: existingSession?.ptySessionId,
      transcriptPath: transcriptPath ?? undefined,
      ptyInputPendingSince: this.ptyInputPendingSince.get(sessionId),
    };

    this.sessions.set(sessionId, session);
    this.sessionsByOvrId.set(overlordId, sessionId);

    // Skip ovr-record persistence for phantom sessions — Claude sometimes
    // writes a transient `~/.claude/sessions/{pid}.json` for an internal
    // sub-step (e.g. file-history snapshot) that exits before any transcript
    // is created. Without this guard, sessionWatcher mints a permanent
    // `ovr-XXX.json` for every such ghost (no name, no messages, never
    // resumable). Persist only when there's evidence of a real session:
    // a transcript file, an existing record, or the process is still alive.
    const isPhantom =
      isNew
      && !transcriptPath
      && !sessionStore.getByOverlordId(overlordId)
      && state === 'closed'
      && !existingSession;
    if (!isPhantom) {
      const rec = sessionStore.ensureFromLive(session);
      const spawnMetadata = this.pendingSpawnMetadata.peek(overlordId);
      if (spawnMetadata) {
        sessionStore.patch(overlordId, spawnMetadata);
        session.group = spawnMetadata.group ?? session.group;
        session.roomCwd = spawnMetadata.roomCwd ?? session.roomCwd;
        this.pendingSpawnMetadata.clear(overlordId);
      }
      // ensureFromLive seeds `icon` only when it creates the record. If the
      // record already existed (e.g. a resume adopting this lineage), patch it —
      // then drop the queue entry now that it's durable.
      if (spawnIcon) {
        if (rec.icon !== spawnIcon) sessionStore.patch(overlordId, { icon: spawnIcon });
        this.pendingSpawnIcons.clear(overlordId);
      }
      if (spawnName) {
        if (!rec.proposedName) sessionStore.patch(overlordId, { proposedName: spawnName });
        this.pendingSpawnNames.clear(overlordId);
      }
    }

    // When a resume inherits the parent's ovrId, mark the parent session as replaced
    // so it no longer appears as an active / stale entry in the UI (mirrors /clear behaviour).
    if (isNew && resumedFrom && resumedFrom !== sessionId) {
      const parentSession = this.sessions.get(resumedFrom);
      if (parentSession && parentSession.overlordId === overlordId && !parentSession.replacedBy) {
        parentSession.replacedBy = sessionId;
        sessionStore.patch(overlordId, { replacedBy: sessionId });
      }
    }

    // Persist plans via artifactStore — dedupes on claudePlanToolUseId so repeated
    // readTranscriptState calls are idempotent. Always kind='plan'.
    if (transcript?.detectedPlans && transcript.detectedPlans.length > 0) {
      for (const p of transcript.detectedPlans) {
        artifactStore.upsertFromClaude({
          overlordId,
          cwd,
          claudePlanToolUseId: p.planToolUseId,
          body: p.plan,
          status: planStatusFromClaude(p.planStatus),
          title: derivePlanTitle(p.plan),
        });
      }
    }

    // A session inserted against a transcript that will never be written again
    // (restore / unarchive / lineage adoption / boot hydration) never reaches
    // refreshTranscript's `changed` branch, so its title sentinel would never
    // apply and the worker keeps its spawn-pool name. Guarded on titleSentinel
    // so this is one-shot per record; runs after the proposedName reconciliation
    // above for the same reason as the ordering note in refreshTranscript.
    this.applyAutoTitle(sessionId);
    if (shouldApplyTitleOnInsert(sessionStore.getByOverlordId(overlordId), transcript?.lastMessage)) {
      this.applyTitleSentinelIfPresent(sessionId, transcript?.lastMessage);
    }

    this.onChange();
    return { isNewWaiting: isNew && state === 'waiting', lastMessage: transcript?.lastMessage };
  }

  remove(sessionId: string): void {
    this.clearLifecycle.completeReplacement(sessionId);
    const existing = this.sessions.get(sessionId);
    if (existing) {
      const ovrId = existing.overlordId;
      // Only remove from sessionsByOvrId if this session is still the active one for this ovrId
      if (ovrId && this.sessionsByOvrId.get(ovrId) === sessionId) {
        this.sessionsByOvrId.delete(ovrId);
      }
      this.sessions.delete(sessionId);
      clearSessionCaches(sessionId, existing.transcriptPath, existing.cwd);
      this.onChange();
    }
  }

  /** Sweep every in-memory Session sharing this ovrId. transferSessionState
   *  (compaction / resume sid changes) leaves the predecessor in this.sessions
   *  with replacedBy set so the snapshot hides it. If the successor is later
   *  deleted, that hidden predecessor re-surfaces as a closed orphan. Returns
   *  the list of sids that were purged. */
  /**
   * A live process reporting a sid that an archived record still owns means the
   * user resumed an archived conversation. Revive that record rather than
   * minting a twin.
   *
   * `resolveOverlordId` is active-tier only by design (see its docstring), so an
   * archived owner is invisible to the normal chain and the sid would otherwise
   * mint a fresh ovrId — producing two records for one sid, with the archived
   * one's title / intent / PR / color orphaned. That is how ovr-hzs1ez74 and
   * ovr-orch0tne ended up sharing 4ead279c.
   *
   * Returns undefined on any doubt so the caller falls back to minting — the
   * session must never end up unrepresented.
   */
  private adoptArchivedOvrId(sessionId: string, pid: number): string | undefined {
    const rec = sessionStore.getArchivedBySessionId(sessionId);
    if (!shouldAdoptArchived(rec, pid, Date.now())) return undefined;
    const revived = archiveManager.unarchiveForAdoption(sessionId);
    if (!revived) return undefined;
    log('info', 'Revived archived session for live pid', {
      sessionId,
      sessionName: revived.proposedName ?? sessionId.slice(0, 8),
      extra: `ovrId=${revived.overlordId} pid=${pid}`,
    });
    return revived.overlordId;
  }

  /** Sids owned by both an active and an archived record. Read-only diagnostic:
   *  merging two records loses data either way, so repair stays manual. */
  findSidCollisions(): Array<{ sessionId: string; activeOvrId: string; archivedOvrId: string }> {
    const out: Array<{ sessionId: string; activeOvrId: string; archivedOvrId: string }> = [];
    const activeBySid = new Map<string, string>();
    for (const rec of sessionStore.listActive()) {
      for (const h of rec.lineage?.history ?? []) activeBySid.set(h.sessionId, rec.overlordId);
      if (rec.lineage?.currentSessionId) activeBySid.set(rec.lineage.currentSessionId, rec.overlordId);
    }
    for (const rec of sessionStore.listArchived()) {
      const sids = new Set([
        rec.lineage?.currentSessionId,
        ...(rec.lineage?.history ?? []).map(h => h.sessionId),
      ].filter((s): s is string => !!s));
      for (const sid of sids) {
        const activeOvrId = activeBySid.get(sid);
        if (activeOvrId) out.push({ sessionId: sid, activeOvrId, archivedOvrId: rec.overlordId });
      }
    }
    return out;
  }

  private logSidCollisions(): void {
    const collisions = this.findSidCollisions();
    for (const c of collisions) {
      console.warn(
        `[boot] sid collision: ${c.sessionId.slice(0, 8)} owned by active ${c.activeOvrId} ` +
        `AND archived ${c.archivedOvrId} — repair manually (GET /api/debug/sid-collisions)`
      );
    }
  }

  purgeOvrId(ovrId: string): string[] {
    if (!ovrId) return [];
    const sids: string[] = [];
    for (const s of this.sessions.values()) {
      if (s.overlordId === ovrId) sids.push(s.sessionId);
    }
    for (const sid of sids) {
      this.markDeleted(sid);
      this.remove(sid);
    }
    return sids;
  }

  /**
   * Register a raw-shell session (no Claude, no transcript). Uses a synthetic
   * sessionId that also serves as ovrId and ptySessionId. The session is never
   * persisted — it exists only in memory until the PTY exits.
   */
  addRawSession(sessionId: string, cwd: string, pid: number, proposedName?: string): Session {
    const session: Session = {
      sessionId,
      overlordId: sessionId,
      sessionHistory: [{ sessionId, attachedAt: Date.now() }],
      provider: undefined,
      providerSessionId: undefined,
      proposedName,
      pid,
      startedAt: Date.now(),
      cwd,
      state: 'working',
      lastActivity: new Date().toISOString(),
      sessionType: 'raw',
      color: this.sessionColorByOvrId(sessionId),
      subagents: [],
      ptySessionId: sessionId,
    };
    this.sessions.set(sessionId, session);
    this.sessionsByOvrId.set(sessionId, sessionId);
    sessionStore.ensureFromLive(session);
    this.onChange();
    return session;
  }

  /**
   * Revive a raw-shell session from disk history (no live PTY). The worker will
   * show up in the office as closed/dormant with a "Restart shell" action.
   */
  addHistoryOnlyRawSession(sessionId: string, cwd: string, proposedName: string | undefined, lastActivity: number): Session {
    const session: Session = {
      sessionId,
      overlordId: sessionId,
      sessionHistory: [{ sessionId, attachedAt: lastActivity }],
      provider: undefined,
      providerSessionId: undefined,
      proposedName,
      pid: 0,
      startedAt: lastActivity,
      cwd,
      state: 'closed',
      lastActivity: new Date(lastActivity).toISOString(),
      sessionType: 'raw',
      color: this.sessionColorByOvrId(sessionId),
      subagents: [],
      ptySessionId: sessionId,
      historyOnly: true,
    };
    this.sessions.set(sessionId, session);
    this.sessionsByOvrId.set(sessionId, sessionId);
    sessionStore.ensureFromLive(session);
    this.onChange();
    return session;
  }

  /**
   * Register a notepad session — a markdown note in the room, no process,
   * no transcript. Content lives in noteStore; the record here only carries
   * name / color / icon / room. Always 'waiting', never closed.
   */
  addNoteSession(sessionId: string, cwd: string, proposedName?: string): Session {
    const now = Date.now();
    const session: Session = {
      sessionId,
      overlordId: sessionId,
      sessionHistory: [{ sessionId, attachedAt: now }],
      provider: undefined,
      providerSessionId: undefined,
      proposedName,
      pid: 0,
      startedAt: now,
      cwd,
      state: 'waiting',
      lastActivity: new Date(now).toISOString(),
      sessionType: 'note',
      color: this.sessionColorByOvrId(sessionId),
      icon: 'notes',
      subagents: [],
    };
    this.sessions.set(sessionId, session);
    this.sessionsByOvrId.set(sessionId, sessionId);
    sessionStore.ensureFromLive(session);
    this.onChange();
    return session;
  }

  /** Note saved — refresh the worker's preview line and freshness. */
  touchNote(sessionId: string, preview: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.sessionType !== 'note') return;
    const lastActivity = new Date().toISOString();
    this.sessions.set(sessionId, { ...session, state: 'waiting', lastMessage: preview, lastActivity });
    sessionStore.patch(sessionId, { lastMessage: preview, lastActivity, noteClosed: undefined });
    this.onChange();
  }

  addManagedProviderSession(
    sessionId: string,
    cwd: string,
    pid: number,
    provider: ManagedProvider,
    proposedName?: string,
    providerSessionId?: string,
  ): Session {
    const session: Session = {
      sessionId,
      overlordId: sessionId,
      sessionHistory: [{ sessionId, attachedAt: Date.now() }],
      provider,
      providerSessionId,
      proposedName,
      pid,
      startedAt: Date.now(),
      cwd,
      state: 'working',
      lastActivity: new Date().toISOString(),
      sessionType: 'embedded',
      color: this.sessionColorByOvrId(sessionId),
      subagents: [],
      ptySessionId: sessionId,
    };
    this.sessions.set(sessionId, session);
    this.sessionsByOvrId.set(sessionId, sessionId);
    sessionStore.ensureFromLive(session);
    this.onChange();
    return session;
  }

  reviveManagedProviderSession(sessionId: string, pid: number): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.pid = pid;
    session.state = 'working';
    session.lastActivity = new Date().toISOString();
    session.loadedAt = Date.now();
    this.onChange();
  }

  clearHistoryOnly(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session && session.historyOnly) {
      this.sessions.set(sessionId, { ...session, historyOnly: false });
      this.onChange();
    }
  }

  reviveRawToWorking(sessionId: string, pid: number): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.set(sessionId, {
      ...session,
      historyOnly: false,
      state: 'working',
      pid,
      startedAt: Date.now(),
      lastActivity: new Date().toISOString(),
    });
    this.onChange();
  }

  setHistoryOnly(sessionId: string, value: boolean): void {
    const session = this.sessions.get(sessionId);
    if (session && !!session.historyOnly !== value) {
      this.sessions.set(sessionId, { ...session, historyOnly: value });
      this.onChange();
    }
  }

  markClosed(sessionId: string): void {
    this.clearLifecycle.completeReplacement(sessionId);
    const session = this.sessions.get(sessionId);
    if (session && session.state !== 'closed') {
      session.state = 'closed';
      if (session.sessionType === 'note') sessionStore.patch(sessionId, { noteClosed: true });
      this.onChange();
    }
  }

  setSessionType(sessionId: string, type: Session['sessionType']): void {
    const session = this.sessions.get(sessionId);
    if (session && session.sessionType !== type) {
      this.sessions.set(sessionId, { ...session, sessionType: type });
      if (session.overlordId) {
        sessionStore.patch(session.overlordId, { sessionType: type });
      }
      this.onChange();
    }
  }

  /**
   * Revive a bridge session that was hydrated as 'closed' from sessionStore on restart.
   * Called when the bridge pipe successfully reconnects — the process is still alive,
   * so we re-open the session to 'idle' and let transcriptWatcher/processChecker take over.
   */
  reviveClosedSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session && session.state === 'closed') {
      session.state = 'waiting';
      // While closed, the 3s poll and refreshTranscript both early-return
      // (state === 'closed'), so the conversation feed froze at its pre-close
      // state. Force a re-read now that we're 'waiting' so the Conversation tab
      // catches up to the live transcript immediately instead of staying out of
      // sync with the PTY until the next user turn lands.
      this.refreshTranscript(sessionId);
      this.onChange();
      console.log(`[stateManager] revived closed session ${sessionId.slice(0, 8)} → waiting`);
    }
  }

  transferName(oldSessionId: string, newSessionId: string): void {
    this.transferSessionState(oldSessionId, newSessionId);
  }

  transferSessionState(oldSessionId: string, newSessionId: string): void {
    const oldSession = this.sessions.get(oldSessionId);
    const newSession = this.sessions.get(newSessionId);
    if (!oldSession || !newSession) return;
    // Treat <local-command-caveat> as a blank name — the old session's name should always win
    const newHasRealName = newSession.proposedName && !newSession.proposedName.startsWith('<local-command-caveat');
    if (!newHasRealName && oldSession.proposedName) {
      newSession.proposedName = oldSession.proposedName;
      if (newSession.overlordId) {
        sessionStore.patch(newSession.overlordId, { proposedName: oldSession.proposedName });
      }
    }
    // Color is keyed by ovrId and inherited via overlordId below — no transfer needed here.
    // Just refresh the baked color field on the session object in case an override exists.
    newSession.color = this.sessionColorByOvrId(newSession.overlordId || oldSession.overlordId);
    // Preserve position in sort order — inherit old session's startedAt so server-side
    // sort (by startedAt) keeps the cleared session at the same index it occupied before.
    newSession.startedAt = oldSession.startedAt;
    // Transfer bridge/PTY connection metadata
    if (oldSession.bridgePipeName) newSession.bridgePipeName = oldSession.bridgePipeName;
    if (oldSession.bridgeMarker) newSession.bridgeMarker = oldSession.bridgeMarker;
    if (oldSession.bridgeTty) newSession.bridgeTty = oldSession.bridgeTty;
    if (oldSession.ptySessionId) newSession.ptySessionId = oldSession.ptySessionId;
    if (oldSession.sessionType !== 'plain') newSession.sessionType = oldSession.sessionType;
    // Inherit stable overlordId — this is the core of the ovrId design.
    // The new session takes over the old session's lineage identity so PTY routing
    // (keyed by ovrId) does not need to change.
    // If newSession already has an overlordId (e.g. it was hydrated from sessionStore at startup),
    // keep it — don't clobber an established PTY link with an interim session's generated ovrId.
    const inheritedOvrId = newSession.overlordId || oldSession.overlordId;
    newSession.overlordId = inheritedOvrId;
    // Inherit session history: merge old + new, deduplicating by sessionId.
    // If newSession already has history (it was a real session, not an interim), union them.
    const oldHistory = oldSession.sessionHistory ?? [{ sessionId: oldSessionId, attachedAt: oldSession.startedAt }];
    const newHistory = newSession.sessionHistory ?? [{ sessionId: newSessionId, attachedAt: newSession.startedAt }];
    const seen = new Set<string>();
    newSession.sessionHistory = [...oldHistory, ...newHistory]
      .filter(e => { if (seen.has(e.sessionId)) return false; seen.add(e.sessionId); return true; })
      .sort((a, b) => a.attachedAt - b.attachedAt);
    this.sessionsByOvrId.set(inheritedOvrId, newSessionId);
    // Link to parent so transcript fallback, name resolution, and summaries carry over
    newSession.resumedFrom = oldSessionId;
    // Mark old session as replaced and clear its bridge/PTY state so it doesn't
    // appear in deriveBridgeRegistry() or cause pipe collisions on reconnect.
    oldSession.replacedBy = newSessionId;
    oldSession.bridgePipeName = undefined;
    oldSession.bridgeMarker = undefined;
    oldSession.ptySessionId = undefined;
    // Persist durable fields onto the (possibly shared) overlord record. The
    // old and new sessions normally share inheritedOvrId, so a single patch
    // captures bridge metadata + replacedBy. If they don't share an ovrId
    // (oldSession had its own), patch oldSession's overlord too to clear bridge.
    sessionStore.patch(inheritedOvrId, {
      bridgePipeName: newSession.bridgePipeName,
      bridgeMarker: newSession.bridgeMarker,
      sessionType: newSession.sessionType,
      resumedFrom: newSession.resumedFrom,
    });
    if (oldSession.overlordId && oldSession.overlordId !== inheritedOvrId) {
      sessionStore.patch(oldSession.overlordId, {
        replacedBy: newSessionId,
        bridgePipeName: undefined,
        bridgeMarker: undefined,
      });
    }
    this.saveBridgeRegistry();
  }

  /**
   * Detect a sid-revert pattern: sessionHistory already contains `candidateSid`
   * at an earlier position than the current active sid for this ovrId. Returns
   * true when a raw 'changed' event with `candidateSid` should be treated as a
   * revert (e.g., post-compaction rebind to original transcript) rather than a
   * forward /clear. Caller must additionally check pid + startedAt.
   */
  isRevertCandidate(ovrId: string, candidateSid: string): boolean {
    const activeSid = this.sessionsByOvrId.get(ovrId);
    if (!activeSid || activeSid === candidateSid) return false;
    if (this.isDeleted(candidateSid)) return false;
    const active = this.sessions.get(activeSid);
    const history = active?.sessionHistory;
    if (!history || history.length < 2) return false;
    const activeEntry = history.find(e => e.sessionId === activeSid);
    const candidateEntry = history.find(e => e.sessionId === candidateSid);
    if (!activeEntry || !candidateEntry) return false;
    return candidateEntry.attachedAt < activeEntry.attachedAt;
  }

  /**
   * Revert the ovrId pointer back to an earlier sid in its history. Used when
   * Claude auto-compaction (or similar) rebinds the session file to the
   * original transcript after a /clear. Transfers live connection metadata
   * forward from the interim session, clears replacedBy on the target, and
   * removes the interim entry from the map (but keeps it in sessionHistory).
   */
  revertToSid(interimSessionId: string, targetSessionId: string): void {
    const interim = this.sessions.get(interimSessionId);
    const target = this.sessions.get(targetSessionId);
    if (!interim || !target) {
      log('sid:revert', 'Revert skipped — missing session', { sessionId: targetSessionId, sessionName: target?.proposedName ?? targetSessionId.slice(0, 8), extra: `interim=${interimSessionId.slice(0, 8)} target=${targetSessionId.slice(0, 8)} interimFound=${!!interim} targetFound=${!!target}` });
      return;
    }
    const ovrId = interim.overlordId;
    if (!ovrId) return;

    // Transfer live connection metadata forward: whatever was on interim
    // is the most recent truth (bridge pipe handle, PTY link, tty).
    if (interim.bridgePipeName) target.bridgePipeName = interim.bridgePipeName;
    if (interim.bridgeMarker) target.bridgeMarker = interim.bridgeMarker;
    if (interim.bridgeTty) target.bridgeTty = interim.bridgeTty;
    if (interim.ptySessionId) target.ptySessionId = interim.ptySessionId;
    if (interim.sessionType !== 'plain') target.sessionType = interim.sessionType;

    // Promote target back to active: clear replacedBy, inherit liveness state.
    target.replacedBy = undefined;
    target.overlordId = ovrId;
    target.state = interim.state;
    target.pid = interim.pid;
    // Keep target.startedAt as-is (original spawn time). Do NOT overwrite with
    // interim.startedAt — we want chronological integrity preserved.
    // Do NOT touch target.resumedFrom — leave it as whatever it was before
    // the interim session was born (typically undefined for the original).
    // Do NOT touch target.sessionHistory — the merged history from the forward
    // transferSessionState is correct; we just point back at an earlier entry.

    this.sessionsByOvrId.set(ovrId, targetSessionId);

    // Remove interim from the live session map. It remains referenced in
    // sessionHistory as a past attachment.
    this.sessions.delete(interimSessionId);
    clearSessionCaches(interimSessionId, interim.transcriptPath, interim.cwd);

    log('sid:revert', 'Reverted ovrId to prior sid', { sessionId: targetSessionId, sessionName: target.proposedName ?? targetSessionId.slice(0, 8), extra: `ovrId=${ovrId} interim=${interimSessionId.slice(0, 8)} target=${targetSessionId.slice(0, 8)}` });
    sessionStore.patch(ovrId, {
      replacedBy: undefined,
      bridgePipeName: target.bridgePipeName,
      bridgeMarker: target.bridgeMarker,
      sessionType: target.sessionType,
    });
    this.onChange();
  }

  setBridgeTty(sessionId: string, tty: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.bridgeTty = tty;
    this.onChange();
  }

  setBridgePipe(sessionId: string, pipeName: string, marker?: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.bridgePipeName = pipeName;
    if (marker !== undefined) session.bridgeMarker = marker;
    if (session.overlordId) {
      const patch: Partial<OverlordSession> = { bridgePipeName: pipeName };
      if (marker !== undefined) patch.bridgeMarker = marker;
      sessionStore.patch(session.overlordId, patch);
    }
    this.saveBridgeRegistry();
    this.onChange();
  }

  setBridgeDead(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.bridgeDead = true;
    log('bridge:dead', 'Bridge pipe permanently lost', { sessionId, sessionName: session.proposedName ?? sessionId.slice(0, 8) });
    this.onChange();
  }

  clearBridgeDead(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || !session.bridgeDead) return;
    session.bridgeDead = undefined;
    this.onChange();
  }

  isBridge(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.sessionType === 'bridge';
  }

  /** Find the active (non-deleted, non-closed) bridge session matching the given marker.
   *  Matches either by stored bridgeMarker, or by deriving the pipeName from the marker
   *  and comparing to bridgePipeName (handles legacy sessions that lack bridgeMarker). */
  findActiveBridgeByMarker(marker: string): Session | undefined {
    const derivedPipe = derivePipeNameFromMarker(marker);
    for (const session of this.sessions.values()) {
      if (this.isDeleted(session.sessionId)) continue;
      if (session.state === 'closed') continue;
      if (session.sessionType !== 'bridge') continue;
      if (session.bridgeMarker === marker || session.bridgePipeName === derivedPipe) {
        return session;
      }
    }
    return undefined;
  }

  deriveBridgeRegistry(): Record<string, string> {
    const registry: Record<string, string> = {};
    for (const session of this.sessions.values()) {
      if (session.sessionType === 'bridge' && session.bridgePipeName) {
        registry[session.sessionId] = session.bridgePipeName;
      }
    }
    return registry;
  }

  private saveBridgeRegistry(): void {
    try {
      const registry = this.deriveBridgeRegistry();
      const registryPath = path.join(os.tmpdir(), 'overlord-bridge-registry.json');
      fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
    } catch { /* ignore */ }
  }

  setPid(sessionId: string, pid: number): void {
    const session = this.sessions.get(sessionId);
    if (session && session.pid !== pid) {
      session.pid = pid;
      this.onChange();
    }
  }

  setProviderSessionId(sessionId: string, providerSessionId: string | undefined): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.providerSessionId === providerSessionId) return;
    session.providerSessionId = providerSessionId;
    if (session.overlordId) {
      sessionStore.patch(session.overlordId, { providerSessionId });
    }
    this.onChange();
  }

  /**
   * Link a managed provider session (codex) to the transcript it turned out to
   * be writing. The 3s transcript poll then drives state + conversation for it
   * exactly like a Claude session.
   */
  attachProviderTranscript(sessionId: string, transcriptPath: string, providerSessionId?: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    // Re-attaching the same path is not a no-op when the session has no feed
    // yet — a closed session hydrated at boot needs its conversation seeded.
    const samePath = session.transcriptPath === transcriptPath
      && session.providerSessionId === providerSessionId
      && (session.activityFeed?.length ?? 0) > 0;
    if (samePath) return;
    session.transcriptPath = transcriptPath;
    if (providerSessionId) session.providerSessionId = providerSessionId;
    // ensureFromLive is a no-op once the record exists with this sessionId as
    // current, so write the path onto the lineage entry directly — otherwise
    // the link is in-memory only and a restart loses the conversation.
    const ovrId = session.overlordId;
    if (ovrId) {
      const rec = sessionStore.getByOverlordId(ovrId);
      if (rec) {
        const history = rec.lineage.history.map(h =>
          h.sessionId === sessionId ? { ...h, transcriptPath } : h,
        );
        sessionStore.patch(ovrId, {
          lineage: { ...rec.lineage, history },
          providerSessionId: providerSessionId ?? rec.providerSessionId,
        });
      }
    }
    // refreshTranscript bails on closed sessions, and a codex worker links most
    // often exactly when it is closed (relink at boot, before a resume). Seed
    // the feed straight from the transcript so the panel isn't blank.
    if (session.state === 'closed') {
      try {
        const st = readTranscriptState(transcriptPath);
        if (st.activityFeed) session.activityFeed = st.activityFeed;
        if (st.lastMessage) session.lastMessage = st.lastMessage;
        if (st.lastActivity) session.lastActivity = st.lastActivity;
        if (st.model) session.model = st.model;
      } catch { /* unreadable transcript — leave the session as-is */ }
    } else {
      this.refreshTranscript(sessionId);
    }
    this.onChange();
  }

  refreshTranscript(sessionId: string): { becameWaiting: boolean; lastMessage?: string; becameWorking: boolean; leftWorking: boolean; transcriptStale: boolean } {
    const session = this.sessions.get(sessionId);
    if (!session || session.state === 'closed') return { becameWaiting: false, becameWorking: false, leftWorking: false, transcriptStale: false };
    const transcriptPath = resolveTranscriptPath(session);
    if (!transcriptPath) return { becameWaiting: false, becameWorking: false, leftWorking: false, transcriptStale: false };

    const prevState = session.state;
    const result = readTranscriptState(transcriptPath);

    // Suppress re-read until /clear replacement is detected (prevents old transcript
    // re-populating feed). BUT: if the transcript was truncated in place (same sid,
    // smaller file — typical for /clear inside a --resume'd session), that IS the
    // replacement event. Clear the pending flag and proceed normally.
    if (this.clearLifecycle.isInFlight(sessionId)) {
      if (result.transcriptTruncated) {
        this.clearLifecycle.completeReplacement(sessionId);
        // Also consume the pending clear replacement entry so the transcript
        // watcher doesn't later match an unrelated orphan to this session.
        this.consumePendingClearReplacement(session.cwd);
      } else {
        return { becameWaiting: false, becameWorking: false, leftWorking: false, transcriptStale: false };
      }
    }
    const subagents = readSubagents(session.cwd, sessionId, transcriptPath);
    const slug = session.slug ?? readSlug(transcriptPath);
    const proposedName = session.proposedName ?? readProposedName(sessionId, transcriptPath);

    // In-place /clear detection: the transcript file was rewritten smaller on
    // disk, which for append-only jsonl means the session reset its context.
    // This happens when /clear runs inside a `--resume`'d session because
    // Claude Code keeps the same sessionId and truncates the existing file
    // instead of creating a new one — so none of the sid-change based /clear
    // paths (sessionEventHandlers 'changed', stale-transcript poll, pending-
    // clear orphan) ever fire. Drop stale pre-clear state on the same session.
    if (result.transcriptTruncated) {
      session.activityFeed = undefined;
      session.lastMessage = undefined;
      session.ptyCompactItems = undefined;
      session.mutedSpeechItems = undefined;
      if (session.sideItems?.length) {
        session.sideItems = undefined;
        if (session.overlordId) sessionStore.patch(session.overlordId, { sideSummaries: undefined });
      }
      session.ptyCompactBaseline = undefined;
      session.ptyCompactBaselineAt = undefined;
      session.ptyCompactBoundarySeen = undefined;
      session.compactCount = undefined;
      session.isCompacting = undefined;
      session.compactIdle = undefined;
      session.needsPermission = undefined;
      session.permissionPromptText = undefined;
      session.isLimitPrompt = undefined;
      // A cleared session is a fresh start — the read marker goes with it.
      session.review = undefined;
      saveReview(sessionId, {});
      session.skillsUsed = undefined;
      // Tickets and PR refs collapse to the pinned ones: the scanner's history
      // died with the transcript, but a pin is a statement about the work, not
      // about the conversation, so it survives the clear.
      const clearedRec = session.overlordId ? sessionStore.getByOverlordId(session.overlordId) : undefined;
      session.jiraKeys = orderJiraKeys(mergeJiraKeys(undefined, undefined, undefined, pinnedJiraKeys(clearedRec)), sanitizeTicketOrder(clearedRec?.ticketOrder));
      session.prRefs = mergePrRefs(undefined, undefined, undefined, pinnedPrRefs(clearedRec));
      session.prRefsAuthored = undefined;
      session.branches = undefined;
      if (session.overlordId) sessionStore.patch(session.overlordId, { jiraKeys: session.jiraKeys, skillsUsed: undefined, prRefs: session.prRefs, prRefsAuthored: undefined, branches: undefined });
      log('clear:detected', 'In-place transcript truncation', {
        sessionId,
        sessionName: session.proposedName ?? sessionId.slice(0, 8),
      });
    }

    const jiraRec = session.overlordId ? sessionStore.getByOverlordId(session.overlordId) : undefined;
    const dismissedKeys = jiraRec?.jiraKeysDismissed;
    // Truncation drops the scanner's history, but user-pinned keys are not
    // transcript-derived — they survive it.
    const pinnedKeys = pinnedJiraKeys(jiraRec);
    const pinnedRefs = pinnedPrRefs(jiraRec);
    // The user's ↑/↓ order applies after every merge (merge puts pins first).
    const ticketOrder = sanitizeTicketOrder(jiraRec?.ticketOrder);
    const mergedJiraKeys = orderJiraKeys(result.transcriptTruncated
      ? mergeJiraKeys(undefined, result.jiraKeys, dismissedKeys, pinnedKeys)
      : mergeJiraKeys(session.jiraKeys, result.jiraKeys, dismissedKeys, pinnedKeys), ticketOrder);
    const mergedSkillsUsed = result.transcriptTruncated
      ? (result.skillsUsed && result.skillsUsed.length > 0 ? result.skillsUsed : undefined)
      : mergeSkillsUsed(session.skillsUsed, result.skillsUsed);
    // Same shape for PR refs: truncation wipes the scanner's history, pins stay.
    const mergedAuthored = mergeWorkRefs(
      result.transcriptTruncated ? undefined : session.prRefsAuthored,
      result.prRefsAuthored, prRefKey, jiraRec?.prRefsDismissed,
    );
    const mergedBranches = mergeWorkRefs(
      result.transcriptTruncated ? undefined : session.branches,
      result.branches, branchRefKey,
    );
    const mergedWorktrees = mergeWorktrees(
      session.worktreePaths,
      withOlderWorktrees(result.worktreeEvents, session.worktreePaths, session.transcriptPath, session.cwd),
      p => isLinkedWorktreeOf(p, session.cwd),
    );
    const worktreesChanged = !shallowArrayEquals(session.worktreePaths, mergedWorktrees);
    session.worktreePaths = mergedWorktrees;
    // Compared with the record, not the session: the first read fills the session only.
    if (session.overlordId && jiraRec && !shallowArrayEquals(jiraRec.worktreePaths, mergedWorktrees)) {
      sessionStore.patch(session.overlordId, { worktreePaths: mergedWorktrees });
    }
    const mergedPrRefs = result.transcriptTruncated
      ? mergePrRefs(undefined, result.prRefs, jiraRec?.prRefsDismissed, pinnedRefs, mergedAuthored)
      : mergePrRefs(session.prRefs, result.prRefs, jiraRec?.prRefsDismissed, pinnedRefs, mergedAuthored);

    const previousReview = loadReview(sessionId);
    const nextReview = reviewAfterMessages(previousReview, result.activityFeed);
    const reviewChanged = nextReview.review !== previousReview.review || nextReview.reviewMessageKey !== previousReview.reviewMessageKey;
    if (reviewChanged) saveReview(sessionId, nextReview);
    session.review = nextReview.review;

    let changed = reviewChanged || worktreesChanged ||
      session.state !== result.state ||
      session.lastActivity !== result.lastActivity ||
      session.lastMessage !== result.lastMessage ||
      !shallowArrayEquals(session.activityFeed, result.activityFeed) ||
      session.model !== result.model ||
      session.inputTokens !== result.inputTokens ||
      session.contextWindow !== result.contextWindow ||
      session.compactCount !== result.compactCount ||
      session.isCompacting !== result.isCompacting ||
      session.needsPermission !== result.needsPermission ||
      !shallowArrayEquals(session.activeMonitors, result.activeMonitors) ||
      session.scheduledWakeupAt !== result.scheduledWakeupAt ||
      session.scheduledWakeupSetAt !== result.scheduledWakeupSetAt ||
      !backgroundTasksEqual(session.backgroundTasks, result.backgroundTasks) ||
      session.slug !== slug ||
      session.proposedName !== proposedName ||
      !shallowArrayEquals(session.jiraKeys, mergedJiraKeys) ||
      !shallowArrayEquals(session.prRefs, mergedPrRefs) ||
      !shallowArrayEquals(session.prRefsAuthored, mergedAuthored) ||
      !shallowArrayEquals(session.branches, mergedBranches) ||
      !shallowArrayEquals(session.skillsUsed, mergedSkillsUsed) ||
      !shallowArrayEquals(session.subagents, subagents);

    if (changed) {
      if (prevState === 'waiting' && result.state !== 'waiting') {
        // Leaving waiting = a real turn started; drop any stale unknown-command bubble.
        session.unknownCommand = undefined;
      }
      // Log state transition
      if (prevState !== result.state) {
        const name = session.proposedName ?? sessionId.slice(0, 8);
        log('session:state', '', {
          sessionId,
          sessionName: name,
          extra: `${prevState} → ${result.state}`,
        });
      }
      session.state = result.state;
      session.lastActivity = result.lastActivity;
      session.lastMessage = result.lastMessage;
      // Merge PTY-sourced compact items into the transcript feed.
      // PTY items carry timing info ("2m 1s · ↑ 698 tokens") that compact_boundary lacks.
      // Keep a PTY item if no transcript compact item is within 60 seconds of it.
      let mergedFeed = result.activityFeed ?? [];
      if (session.ptyCompactItems && session.ptyCompactItems.length > 0) {
        const transcriptCompactTimes = mergedFeed
          .filter(i => i.kind === 'compact' && i.timestamp)
          .map(i => new Date(i.timestamp!).getTime());
        const orphanPtyItems = session.ptyCompactItems.filter(ptyItem => {
          if (!ptyItem.timestamp) return true;
          const t = new Date(ptyItem.timestamp).getTime();
          return !transcriptCompactTimes.some(tc => Math.abs(tc - t) < 60_000);
        });
        if (orphanPtyItems.length > 0) {
          // Insert PTY compact items in chronological position.
          // activityFeed is oldest-first (readTranscriptState uses unshift in backward scan),
          // so ascending-time sort keeps that order.
          mergedFeed = [...mergedFeed, ...orphanPtyItems].sort((a, b) => {
            const ta = a.timestamp ? new Date(a.timestamp).getTime() : 0;
            const tb = b.timestamp ? new Date(b.timestamp).getTime() : 0;
            return ta - tb;
          });
        }
      }
      if (session.mutedSpeechItems?.length) mergedFeed = mergeByTime(mergedFeed, session.mutedSpeechItems);
      if (session.sideItems?.length) mergedFeed = mergeByTime(mergedFeed, session.sideItems);
      session.activityFeed = mergedFeed.length > 0 ? mergedFeed : undefined;
      session.feedTruncated = (result as { feedTruncated?: boolean }).feedTruncated;
      this.syncMessageViews(session);
      if (session.model !== result.model) {
        session.model = result.model;
        if (session.overlordId && result.model) {
          sessionStore.patch(session.overlordId, { model: result.model });
        }
      }
      session.inputTokens = result.inputTokens;
      session.contextWindow = result.contextWindow;
      session.compactCount = result.compactCount;
      // Keep isCompacting sticky while PTY has seen "Compacting conversation…"
      // and the transcript hasn't yet recorded a new compact_boundary.
      // Release conditions (handle race where PTY fires after boundary already landed):
      //   1. compactCount advanced past baseline — normal path
      //   2. transcript's own isCompacting was seen true and has since gone false — boundary observed
      //   3. TTL safety: baseline older than 5 minutes — avoid permanent stuck state
      const baseline = session.ptyCompactBaseline;
      if (baseline !== undefined && result.isCompacting) {
        session.ptyCompactBoundarySeen = true;
      }
      const baselineAgeMs = session.ptyCompactBaselineAt ? Date.now() - session.ptyCompactBaselineAt : 0;
      const countAdvanced = baseline !== undefined && (result.compactCount ?? 0) > baseline;
      const boundaryObserved = baseline !== undefined && session.ptyCompactBoundarySeen === true && !result.isCompacting;
      const ttlExpired = baseline !== undefined && baselineAgeMs > COMPACT_STICKY_TTL_MS;
      const boundaryLanded = countAdvanced || boundaryObserved || ttlExpired;
      if (boundaryLanded) {
        session.ptyCompactBaseline = undefined;
        session.ptyCompactBaselineAt = undefined;
        session.ptyCompactBoundarySeen = undefined;
      }
      const stickyCompacting = baseline !== undefined && !boundaryLanded;
      session.isCompacting = result.isCompacting || stickyCompacting;
      if (!stickyCompacting) session.compactIdle = undefined;
      // Only overwrite permissionMode from transcript if screen hasn't locked it recently
      // and the value actually differs (avoids gratuitous onChange churn).
      if (result.permissionMode
        && result.permissionMode !== session.permissionMode
        && !(session.permissionModeLockedUntil && Date.now() < session.permissionModeLockedUntil)) {
        session.permissionMode = result.permissionMode;
      }
      // Detect rate-limit text in the activity feed (for plain/bridge sessions where
      // permissionChecker can't read the screen). Check last 8 feed items.
      // Match only Claude Code's own limit notice. A generic /rate.?limit/ also
      // matched ordinary prose ("rate limits to agree" in a meeting summary) and
      // surfaced the whole 8 KB message as a fake limit prompt.
      const RATE_LIMIT_RE = /you'?ve hit your (?:daily |usage )?limit|usage limit reached/i;
      // Feed is oldest-first — the notice, if any, is among the newest items.
      const recentMessages = mergedFeed.slice(-8).filter(item => item.kind === 'message' && item.content);
      const rateLimitItem = result.state === 'waiting'
        ? recentMessages.find(item => RATE_LIMIT_RE.test(item.content))
        : undefined;
      const feedHasRateLimit = rateLimitItem !== undefined;
      // Only update needsPermission from transcript when it clears (goes false).
      // Setting it true is owned by transcriptReader/addOrUpdate; clearing is also
      // done here when the session advances (transcript no longer shows stale tool_use).
      if (!result.needsPermission && !feedHasRateLimit || session.permissionMode === 'bypassPermissions') {
        session.needsPermission = undefined;
        session.isLimitPrompt = undefined;
        session.permissionPromptText = undefined;
      } else if (!session.needsPermission && feedHasRateLimit) {
        // Rate-limit detected in feed — show PermissionPrompt dialog
        const suppressed = session.permissionApprovedAt &&
          Date.now() - session.permissionApprovedAt < 30_000;
        if (!suppressed) {
          session.needsPermission = true;
          session.isLimitPrompt = true;
          if (!session.permissionPromptText) {
            // Show only the line carrying the notice, never the whole message.
            const line = rateLimitItem.content.split('\n').find(l => RATE_LIMIT_RE.test(l))?.trim();
            session.permissionPromptText = line ? line.slice(0, 300) : 'Rate limit reached';
          }
        }
      } else if (!session.needsPermission) {
        // Respect the 30s suppression window after user approved
        const suppressed = session.permissionApprovedAt &&
          Date.now() - session.permissionApprovedAt < 30_000;
        const isBypass = session.permissionMode === 'bypassPermissions';
        if (!suppressed && !isBypass) {
          session.needsPermission = result.needsPermission;
          if (result.permissionPromptText && !session.permissionPromptText) {
            session.permissionPromptText = result.permissionPromptText;
          }
        }
      }
      // Update pendingQuestion: set when present, clear when gone
      session.pendingQuestion = result.pendingQuestion ?? undefined;
      session.activeMonitors = result.activeMonitors;
      session.scheduledWakeupAt = result.scheduledWakeupAt;
      session.scheduledWakeupSetAt = result.scheduledWakeupSetAt;
      session.scheduledWakeupReason = result.scheduledWakeupReason;
      session.backgroundTasks = result.backgroundTasks;
      if (session.slug !== slug) {
        session.slug = slug;
        if (session.overlordId && slug) {
          sessionStore.patch(session.overlordId, { slug });
        }
      }
      if (session.proposedName !== proposedName) {
        session.proposedName = proposedName;
        if (session.overlordId) {
          sessionStore.patch(session.overlordId, { proposedName });
        }
      }
      // Apply title sentinel AFTER proposedName reconciliation — otherwise the
      // reconcile step above would clobber the sentinel rename using the stale
      // `proposedName` local captured before the sentinel ran.
      this.applyAutoTitle(sessionId);
      this.applyTitleSentinelIfPresent(sessionId, result.lastMessage);
      session.subagents = subagents;
      session.transcriptPath = transcriptPath;
      if (!shallowArrayEquals(session.jiraKeys, mergedJiraKeys)) {
        session.jiraKeys = mergedJiraKeys;
        if (session.overlordId) sessionStore.patch(session.overlordId, { jiraKeys: mergedJiraKeys });
      }
      if (!shallowArrayEquals(session.prRefs, mergedPrRefs)) {
        session.prRefs = mergedPrRefs;
        if (session.overlordId) sessionStore.patch(session.overlordId, { prRefs: mergedPrRefs });
      }
      if (!shallowArrayEquals(session.prRefsAuthored, mergedAuthored)) {
        session.prRefsAuthored = mergedAuthored;
        if (session.overlordId) sessionStore.patch(session.overlordId, { prRefsAuthored: mergedAuthored });
      }
      if (!shallowArrayEquals(session.branches, mergedBranches)) {
        session.branches = mergedBranches;
        if (session.overlordId) sessionStore.patch(session.overlordId, { branches: mergedBranches });
      }
      if (!shallowArrayEquals(session.skillsUsed, mergedSkillsUsed)) {
        session.skillsUsed = mergedSkillsUsed;
        if (session.overlordId) sessionStore.patch(session.overlordId, { skillsUsed: mergedSkillsUsed });
      }
    }

    if (changed) {
      this.onChange();
    }
    // Kept out of `changed`: output-file progress must not reset the stale-transcript counter.
    if (syncProgress(sessionId, session.backgroundTasks, result.backgroundTaskStatuses)) {
      session.backgroundProgress = getProgressCards(sessionId);
      this.onChange();
    }

    // Stale transcript detection: track consecutive unchanged lastActivity for active sessions
    let transcriptStale = false;
    if (session.state === 'working' || session.state === 'thinking') {
      if (!changed || session.lastActivity === result.lastActivity) {
        session.staleCount = (session.staleCount ?? 0) + 1;
        if (session.staleCount >= 3) {
          transcriptStale = true;
          session.staleCount = 0; // reset so it triggers once, not repeatedly
        }
      } else {
        session.staleCount = 0;
      }
    } else {
      session.staleCount = 0;
    }

    const becameWaiting = prevState !== 'waiting' && result.state === 'waiting';
    const becameWorking = (prevState !== 'working' && prevState !== 'thinking') && (result.state === 'working' || result.state === 'thinking');
    const leftWorking = (prevState === 'working' || prevState === 'thinking') && (result.state !== 'working' && result.state !== 'thinking');
    return { becameWaiting, lastMessage: becameWaiting ? result.lastMessage : undefined, becameWorking, leftWorking, transcriptStale };
  }

  /** User clicked × on a Jira chip. Drop it from live + persisted jiraKeys and
   *  remember it under jiraKeysDismissed so the next transcript scan can't
   *  re-add it via mergeJiraKeys. Idempotent. */
  dismissJiraKey(sessionId: string, key: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !session.overlordId) return false;
    const rec = sessionStore.getByOverlordId(session.overlordId);
    if (!rec) return false;
    const nextKeys = (session.jiraKeys ?? []).filter(k => k !== key);
    const prevDismissed = rec.jiraKeysDismissed ?? [];
    const nextDismissed = prevDismissed.includes(key)
      ? prevDismissed
      : [key, ...prevDismissed].slice(0, JIRA_DISMISSED_MAX);
    // A pinned key must also lose its pin, otherwise mergeJiraKeys re-adds it
    // on the next transcript read (pinned is exempt from the dismissed filter).
    const prevPinned = rec.jiraKeysPinned ?? [];
    const nextPinned = prevPinned.filter(k => k !== key);
    const nextPins = withoutPinsFor(rec.pins, { jiraKey: key });
    session.jiraKeys = nextKeys.length > 0 ? nextKeys : undefined;
    sessionStore.patch(session.overlordId, {
      jiraKeys: nextKeys.length > 0 ? nextKeys : undefined,
      jiraKeysDismissed: nextDismissed,
      jiraKeysPinned: nextPinned.length > 0 ? nextPinned : undefined,
      ...(nextPins ? { pins: nextPins.length > 0 ? nextPins : undefined } : {}),
    });
    this.onChange();
    return true;
  }

  /** User moved a ticket up/down in the context column: store the order and
   *  apply it to the live jiraKeys right away. Returns false for unknown sessions. */
  setTicketOrder(sessionId: string, keys: string[]): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !session.overlordId) return false;
    const rec = sessionStore.getByOverlordId(session.overlordId);
    if (!rec) return false;
    const order = sanitizeTicketOrder(keys);
    const nextKeys = orderJiraKeys(session.jiraKeys, order);
    session.jiraKeys = nextKeys;
    sessionStore.patch(session.overlordId, { ticketOrder: order, jiraKeys: nextKeys });
    this.onChange();
    return true;
  }

  /** User clicked + (or bring-to-front) on an inline Jira key in the
   *  conversation feed. Pins the key at the front of jiraKeys so it survives
   *  every later transcript scan, and clears any earlier dismissal. Idempotent;
   *  returns false only for unknown sessions. */
  pinJiraKey(sessionId: string, key: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !session.overlordId) return false;
    const rec = sessionStore.getByOverlordId(session.overlordId);
    if (!rec) return false;
    const nextDismissed = (rec.jiraKeysDismissed ?? []).filter(k => k !== key);
    // The key becomes a ticket pin at the front. Without a Jira base URL there
    // is no link to pin, so it falls back to the legacy key-only list.
    const base = globalSettingsStore.get().jiraBaseUrl?.replace(/\/+$/, '');
    let nextPins = rec.pins;
    let nextLegacy = (rec.jiraKeysPinned ?? []).filter(k => k !== key);
    if (base) {
      nextPins = frontPin(rec.pins, { url: `${base}/browse/${key}`, title: key, kind: 'ticket' });
    } else {
      nextLegacy = [key, ...nextLegacy].slice(0, JIRA_KEYS_MAX);
    }
    const pinned = pinnedJiraKeys({ pins: nextPins, jiraKeysPinned: nextLegacy });
    const nextKeys = orderJiraKeys(mergeJiraKeys(session.jiraKeys, undefined, nextDismissed, pinned), sanitizeTicketOrder(rec.ticketOrder));
    session.jiraKeys = nextKeys;
    sessionStore.patch(session.overlordId, {
      jiraKeys: nextKeys,
      pins: nextPins,
      jiraKeysPinned: nextLegacy.length > 0 ? nextLegacy : undefined,
      jiraKeysDismissed: nextDismissed.length > 0 ? nextDismissed : undefined,
    });
    this.onChange();
    return true;
  }

  /** User clicked × on a PR chip. Mirrors dismissJiraKey: drop it from the live +
   *  persisted list, blocklist it so the transcript scanner can't re-add it, and
   *  strip any pin (pinned refs are exempt from the blocklist, so a surviving pin
   *  would resurrect the ref on the next read). Idempotent. */
  dismissPr(sessionId: string, ref: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !session.overlordId) return false;
    const rec = sessionStore.getByOverlordId(session.overlordId);
    if (!rec) return false;
    const key = prRefKey(ref);
    const nextRefs = (session.prRefs ?? []).filter(r => prRefKey(r) !== key);
    const prevDismissed = rec.prRefsDismissed ?? [];
    const nextDismissed = prevDismissed.some(r => prRefKey(r) === key)
      ? prevDismissed
      : [ref, ...prevDismissed].slice(0, PR_DISMISSED_MAX);
    const nextPinned = (rec.prRefsPinned ?? []).filter(r => prRefKey(r) !== key);
    const nextAuthored = (session.prRefsAuthored ?? []).filter(r => prRefKey(r) !== key);
    const nextPins = withoutPinsFor(rec.pins, { prRef: ref });
    session.prRefs = nextRefs.length > 0 ? nextRefs : undefined;
    session.prRefsAuthored = nextAuthored.length > 0 ? nextAuthored : undefined;
    sessionStore.patch(session.overlordId, {
      prRefs: nextRefs.length > 0 ? nextRefs : undefined,
      prRefsAuthored: session.prRefsAuthored,
      prRefsDismissed: nextDismissed,
      prRefsPinned: nextPinned.length > 0 ? nextPinned : undefined,
      ...(nextPins ? { pins: nextPins.length > 0 ? nextPins : undefined } : {}),
    });
    this.onChange();
    return true;
  }

  /** User clicked + on a PR link in the conversation feed. Pins the ref so it
   *  leads prRefs and survives every later scan, and clears any earlier
   *  dismissal. Idempotent; returns false only for unknown sessions. */
  pinPr(sessionId: string, ref: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !session.overlordId) return false;
    const rec = sessionStore.getByOverlordId(session.overlordId);
    if (!rec) return false;
    const key = prRefKey(ref);
    const nextDismissed = (rec.prRefsDismissed ?? []).filter(r => prRefKey(r) !== key);
    // The ref becomes a PR pin, unless one already points at it.
    const hasPin = (rec.pins ?? []).some(p => { const r = prRefOfPin(p); return r !== undefined && prRefKey(r) === key; });
    let nextPins = rec.pins;
    if (!hasPin) {
      const i = ref.lastIndexOf('#');
      const url = `https://github.com/${ref.slice(0, i)}/pull/${ref.slice(i + 1)}`;
      const added = upsertPin(rec.pins, { url, ...classifyPinUrl(url) });
      if ('error' in added) return false;
      nextPins = added.pins;
    }
    const nextRefs = mergePrRefs(session.prRefs, undefined, nextDismissed, pinnedPrRefs({ pins: nextPins, prRefsPinned: rec.prRefsPinned }));
    session.prRefs = nextRefs;
    sessionStore.patch(session.overlordId, {
      prRefs: nextRefs,
      pins: nextPins,
      prRefsDismissed: nextDismissed.length > 0 ? nextDismissed : undefined,
    });
    this.onChange();
    return true;
  }

  /** User asked for fresh ticket + PR statuses on one session. Drops the cached
   *  entries for its keys/refs; the next getSnapshot tick sees the miss and
   *  schedules the refetch on the existing background paths, so nothing here
   *  blocks or fetches. Returns how many of each were dropped, or null for an
   *  unknown session. */
  refreshSessionMeta(sessionId: string): { keys: number; refs: number } | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const keys = session.jiraKeys ?? [];
    const refs = session.prRefs ?? [];
    invalidateJiraKeys(keys);
    this.prMetaCache.invalidate(refs);
    this.onChange();
    return { keys: keys.length, refs: refs.length };
  }

  /**
   * Set (or clear, with `undefined`) the user's review marker.
   *
   * 'read' silences the pulsing WAITING bubble and auto-clears on the next turn.
   *
   * Returns the resulting state, or null when the session is unknown/closed.
   */
  setReviewByUser(sessionId: string, review: SessionReview | undefined): ReviewState | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.state === 'closed') return null;

    const next: ReviewState = review === 'read' ? reviewAfterMessages({ review: 'read' }, session.activityFeed) : {};

    session.review = next.review;
    saveReview(sessionId, next);
    this.onChange();
    return next;
  }

  /** Convenience toggle behind the rail's ✓ button — 'read' ⇄ cleared. */
  toggleReadByUser(sessionId: string): ReviewState | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.state === 'closed') return null;
    return this.setReviewByUser(sessionId, session.review === 'read' ? undefined : 'read');
  }

  clearHintOnInput(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    let changed = false;
    // Terminal input includes automatic status replies during startup. Wait
    // for an actual conversation message before clearing the read marker.
    // Only promote to 'working' if the session has prior activity — otherwise a
    // brand-new embedded session (which may emit spurious terminal input during
    // startup) would flip to 'working' before the user has actually typed anything.
    if (session.state === 'waiting' && session.activityFeed && session.activityFeed.length > 0) {
      session.state = 'working';
      changed = true;
    }
    if (changed) this.onChange();
  }

  setNeedsPermission(sessionId: string, value: boolean, promptText?: string, isLimitPrompt?: boolean): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (value) {
      // Suppress re-detection for 30s after user approved
      if (session.permissionApprovedAt && Date.now() - session.permissionApprovedAt < 30_000) {
        return;
      }
      if (!session.needsPermission) {
        session.needsPermission = true;
        session.permissionPromptText = promptText;
        session.isLimitPrompt = isLimitPrompt;
        this.onChange();
      } else if (promptText && promptText !== session.permissionPromptText) {
        // Screen reader text is richer than transcript-derived text — always update
        session.permissionPromptText = promptText;
        session.isLimitPrompt = isLimitPrompt;
        this.onChange();
      }
    } else {
      session.permissionApprovedAt = Date.now();  // start suppression window
      if (session.needsPermission || session.permissionPromptText !== undefined) {
        session.needsPermission = undefined;
        session.permissionPromptText = undefined;
        session.isLimitPrompt = undefined;
        this.onChange();
      }
    }
  }

  /** Record an "Unknown command: /x" the PTY stream detector saw. Screen-grid derived,
   *  never in the transcript. Transient/live-only (not persisted). Cleared by the next
   *  real activity (worker goes active, transcript advances, or /clear). Accepts a Claude
   *  sessionId or an ovrId — the PTY path only knows ovrId. */
  setUnknownCommand(sessionId: string, cmd: string): void {
    const claudeId = this.toClaudeId(sessionId);
    const session = this.sessions.get(claudeId);
    if (!session) return;
    if (session.unknownCommand === cmd) return;
    session.unknownCommand = cmd;
    this.onChange();
  }

  /** Clear the unknown-command bubble once the worker does something real. */
  private clearUnknownCommand(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.unknownCommand === undefined) return;
    session.unknownCommand = undefined;
    this.onChange();
  }

  /** Set/clear a pending AskUserQuestion detected from the live PTY screen.
   *  Stored separately from transcript-derived pendingQuestion (which refreshTranscript
   *  overwrites every tick); surfaced as the pendingQuestion fallback in getSnapshot. */
  setScreenQuestion(sessionId: string, question: PendingQuestionSet | null, screenReadable?: boolean): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const prev = session.screenQuestion;
    // `screenQuestionAbsent` records positive evidence that no menu is on screen —
    // only meaningful when we actually managed to read the screen.
    const prevAbsent = session.screenQuestionAbsent;
    session.screenQuestionAbsent = question ? false : (screenReadable ? true : undefined);
    const absentChanged = prevAbsent !== session.screenQuestionAbsent;
    if (question) {
      // Only fire onChange when the question text actually changes (avoid churn).
      const changed = !prev || JSON.stringify(prev) !== JSON.stringify(question);
      session.screenQuestion = question;
      if (changed || absentChanged) this.onChange();
    } else if (prev || absentChanged) {
      session.screenQuestion = undefined;
      this.onChange();
    }
  }

  /** Called when /clear is injected. Immediately wipes the activity feed and blocks
   *  refreshTranscript from re-reading the old transcript until replacement is detected. */
  clearActivityFeed(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.clearLifecycle.markCleared(sessionId);
    session.activityFeed = [];
    session.pendingQuestion = undefined;
    session.lastMessage = undefined;
    session.unknownCommand = undefined;
    this.onChange();
  }

  markPendingClearReplacement(sessionId: string, cwd: string): void {
    this.clearLifecycle.markPendingReplacement(sessionId, cwd);
  }

  consumePendingClearReplacement(cwd: string): { sessionId: string } | null {
    return this.clearLifecycle.consumePendingReplacement(cwd);
  }

  /** @deprecated No-op. Request summaries superseded by Task.title. */
  setRequestSummary(_sessionId: string, _summary: string): void { /* no-op */ }

  /** Sets the rolling intent summary for a session and broadcasts the update. */
  setIntent(sessionId: string, intent: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (session.intent === intent) return;
    session.intent = intent;
    if (session.overlordId) sessionStore.patch(session.overlordId, { intent });
    this.onChange();
  }

  setCompacting(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.isCompacting) return;
    session.isCompacting = true;
    this.onChange();
  }

  /** A `say` call swallowed while agents' voice is muted: show its text in the
   *  session's conversation. Returns false when no live session matches. */
  addMutedSpeech(sessionIdOrOvr: string, text: string, now = Date.now(), muted = true): boolean {
    const session = this.sessions.get(sessionIdOrOvr) ?? this.getActiveClaudeByOvr(sessionIdOrOvr);
    if (!session) return false;
    const item: import('../types.js').ActivityItem = {
      kind: 'speech', content: text, timestamp: new Date(now).toISOString(), speechMuted: muted,
    };
    session.mutedSpeechItems = [...(session.mutedSpeechItems ?? []), item].slice(-MUTED_SPEECH_MAX);
    // Oldest-first feed; the next transcript refresh re-merges by time.
    session.activityFeed = [...(session.activityFeed ?? []), item];
    this.onChange();
    return true;
  }

  /** Checked-out branch of a folder (already watched for its room). */
  gitBranchFor(cwd: string): string | undefined {
    return this.gitWatcher.watch(cwd) || undefined;
  }

  /** Mark a title/summary as running in the hidden worker (or failed / done). */
  setSideTask(sessionId: string, task: Session['sideTask']): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.sideTask = task;
    this.onChange();
  }

  /** Rename from a title generated aside — same path as the title sentinel. */
  applySideTitle(sessionId: string, title: string): boolean {
    const rec = sessionStore.getBySessionId(sessionId);
    if (!rec) return false;
    const nextName = nextNameForTitle(rec.proposedName, title);
    sessionStore.patch(rec.overlordId, { proposedName: nextName, autoTitleWords: undefined });
    const live = this.sessions.get(sessionId);
    if (live) live.proposedName = nextName;
    this.onChange();
    log('info', 'Title set aside', { sessionId, sessionName: nextName });
    return true;
  }

  /** Show a summary generated aside in the conversation, and persist it. */
  addSideSummary(sessionId: string, text: string, now = Date.now()): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    const item: ActivityItem = { kind: 'summary', content: text, timestamp: new Date(now).toISOString() };
    session.sideItems = [...(session.sideItems ?? []), item];
    session.activityFeed = [...(session.activityFeed ?? []), item];
    const ovr = session.overlordId;
    if (ovr) sessionStore.patch(ovr, { sideSummaries: session.sideItems.map(i => ({ content: i.content, timestamp: i.timestamp! })) });
    this.onChange();
    return true;
  }

  addPtyCompact(sessionIdOrOvr: string, text: string): void {
    // Callers pass either a Claude sessionId or an overlordId — resolve to the active session.
    const session = this.sessions.get(sessionIdOrOvr) ?? this.getActiveClaudeByOvr(sessionIdOrOvr);
    if (!session) return;
    // If the transcript already recorded a compact_boundary within the last 30s,
    // this PTY detection is late — the compact already finished. Drop it entirely
    // so we don't flip isCompacting back on and block sends.
    const now = Date.now();
    const recentTranscriptBoundary = (session.activityFeed ?? []).some(i =>
      i.kind === 'compact' && i.compactMeta && i.timestamp &&
      now - new Date(i.timestamp).getTime() < 30_000
    );
    if (recentTranscriptBoundary) return;
    // Spinner redraws can re-trigger the detector; one compaction = one feed item.
    if (session.isCompacting && session.ptyCompactBaseline !== undefined) return;
    const item: import('../types.js').ActivityItem = {
      kind: 'compact',
      content: text,
      timestamp: new Date(now).toISOString(),
    };
    if (!session.ptyCompactItems) session.ptyCompactItems = [];
    session.ptyCompactItems.push(item);
    // activityFeed is oldest-first; append to the end so the compact item
    // shows at the newest position in the Conversation Tab.
    if (!session.activityFeed) session.activityFeed = [];
    session.activityFeed.push(item);
    session.isCompacting = true;
    session.compactIdle = isIdleCompaction(session.lastActivity, now) || undefined;
    // Snapshot the current compactCount — refreshTranscript will keep
    // isCompacting sticky until compactCount advances past this baseline,
    // i.e. a real compact_boundary lands in the transcript.
    if (session.ptyCompactBaseline === undefined) {
      session.ptyCompactBaseline = session.compactCount ?? 0;
      session.ptyCompactBaselineAt = now;
      session.ptyCompactBoundarySeen = undefined;
    }
    this.onChange();
  }

  /** Normalize an incoming id (may be ovrId or Claude sessionId) to the active Claude sessionId.
   *  Override maps (lastPtyActivityAt, bridgeActiveOverride) are read by Claude sessionId in
   *  addOrUpdate, so writers that receive ovrId must translate first. */
  private toClaudeId(id: string): string {
    return this.sessionsByOvrId.get(id) ?? id;
  }

  /** Record PTY output activity for a session — overrides stale 'waiting' state in snapshot. */
  setPtyActive(sessionId: string): void {
    const claudeId = this.toClaudeId(sessionId);
    const until = this.suppressPromoteUntil.get(claudeId);
    if (until && Date.now() < until) {
      // Suppressed: don't bump lastPtyActivityAt and don't promote. This is for self-induced
      // PTY redraws (e.g. shift+tab status-bar refresh) that shouldn't flip WAITING→WORKING.
      return;
    }
    this.lastPtyActivityAt.set(claudeId, Date.now());
    this.promoteToWorkingIfWaiting(claudeId);
  }

  /** Suppress the next ~durationMs of PTY-activity-driven WAITING→WORKING promotion for this session.
   *  Used when we inject input (shift+tab) that causes a brief redraw we shouldn't mistake for work. */
  suppressPtyPromotion(sessionId: string, durationMs: number): void {
    const claudeId = this.toClaudeId(sessionId);
    this.suppressPromoteUntil.set(claudeId, Date.now() + durationMs);
  }

  /** Persistently mark a bridge session as active (spinner detected). Cleared when idle prompt seen. */
  setBridgeActive(sessionId: string, active: boolean): void {
    const claudeId = this.toClaudeId(sessionId);
    const was = this.bridgeActiveOverride.has(claudeId);
    if (active) {
      this.bridgeActiveOverride.add(claudeId);
      this.promoteToWorkingIfWaiting(claudeId);
      // The worker started doing real work — supersede any stale unknown-command bubble.
      this.clearUnknownCommand(claudeId);
    } else {
      this.bridgeActiveOverride.delete(claudeId);
    }
    // Only broadcast when the active flag actually flipped. Spinner ticks hit
    // this setter dozens of times per second with the same value and used to
    // trigger a full snapshot rebuild + fan-out on every chunk.
    if (was !== active) this.onChange();
  }

  /** Flip 'waiting' → 'working' immediately when terminal activity is detected,
   *  without waiting for the next transcript write. Guarded by activityFeed so
   *  brand-new sessions emitting startup output don't get promoted. */
  private promoteToWorkingIfWaiting(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (session.state !== 'waiting') return;
    if (!session.activityFeed || session.activityFeed.length === 0) return;
    session.state = 'working';
    this.onChange();
  }

  /** Mark that the user has typed non-Enter input in the PTY terminal. */
  setPtyInputPending(sessionId: string): void {
    if (!this.ptyInputPendingSince.has(sessionId)) {
      const since = Date.now();
      this.ptyInputPendingSince.set(sessionId, since);
      // Also mutate the stored session object so getSnapshot() sees the new value immediately.
      const session = this.sessions.get(sessionId);
      if (session) session.ptyInputPendingSince = since;
      this.onChange();
    }
  }

  /** Clear pending PTY input (user pressed Enter). */
  clearPtyInputPending(sessionId: string): void {
    if (this.ptyInputPendingSince.has(sessionId)) {
      this.ptyInputPendingSince.delete(sessionId);
      const session = this.sessions.get(sessionId);
      if (session) session.ptyInputPendingSince = undefined;
      this.onChange();
    }
  }

  setPermissionMode(sessionId: string, mode: string | undefined): void {
    // Callers pass either a Claude sessionId or an ovrId. Normalize so the PTY-output
    // path (which only knows ovrId) still hits the right session.
    const claudeId = this.toClaudeId(sessionId);
    const session = this.sessions.get(claudeId);
    if (!session) return;
    // Any realtime source (PTY detection, cycle endpoint, bridge handler, screen reader)
    // permanently wins over the transcript's permissionMode field. The transcript value
    // lags by design — it reflects what Claude wrote with the last user message, not the
    // current status bar — so once a realtime source has spoken we trust it indefinitely.
    // The next realtime call overwrites this value directly.
    session.permissionModeLockedUntil = Number.MAX_SAFE_INTEGER;
    if (session.permissionMode !== mode) {
      session.permissionMode = mode;
      this.onChange();
    }
  }

  updateAlivePids(pids: Set<number>): void {
    let anyChanged = false;
    for (const session of this.sessions.values()) {
      // Codex sessions discovered from disk carry pid 0 — the `pid <= 0` guard
      // skips them. A codex session we spawned has a real pid and is tracked
      // exactly like opencode (PTY activity drives state, no transcript).
      if (session.pid <= 0) continue;
      if (session.sessionType === 'raw') continue;
      if (isManagedProvider(session.provider) && !session.transcriptPath && session.state !== 'closed') {
        const lastPtyAt = this.lastPtyActivityAt.get(session.sessionId);
        const shouldBeWorking = lastPtyAt != null && Date.now() - lastPtyAt < 5000;
        const nextState: WorkerState = shouldBeWorking ? 'working' : 'waiting';
        if (session.state !== nextState) {
          session.state = nextState;
          anyChanged = true;
        }
      }
      if (!pids.has(session.pid) && session.state !== 'closed') {
        // The PTY we hold is the truth about its process; `pids` can be older
        // than the spawn (Windows `tasklist` takes 2-4 s), and a resumed
        // session's transcript is still as old as its last turn, so neither
        // freshness check below would save it. onExit closes it when it ends.
        if (session.overlordId && this.hasLivePtyFn(session.overlordId)) continue;
        // Don't override transcript-based state if the session was recently active.
        // This prevents process-checker from fighting refreshTranscript when the PID
        // in the session file belongs to a shell/wrapper (e.g. IntelliJ terminal)
        // rather than the actual node process.
        const lastActivityAge = Date.now() - new Date(session.lastActivity).getTime();
        if (lastActivityAge > 30_000) {
          // Guard for ALL sessions: check transcript file mtime before closing.
          // The PID in the session file may belong to a shell/wrapper rather than
          // the actual node process, so verify the transcript isn't being written to.
          const transcriptPath = resolveTranscriptPath(session);
          if (transcriptPath) {
            try {
              const stat = fs.statSync(transcriptPath);
              const transcriptAge = Date.now() - stat.mtimeMs;
              if (transcriptAge < 120_000) {
                continue; // transcript recently written — session likely still alive
              }
            } catch { /* file gone, proceed with closing */ }
          }
          session.state = 'closed';
          anyChanged = true;
        }
      }
    }
    if (anyChanged) {
      this.onChange();
    }
  }

  /**
   * Delete on-disk overlord-session records whose underlying Claude transcripts
   * are either missing or untouched for longer than `maxAgeMs`.
   *
   * Uses transcript mtime as the freshness signal (OverlordSession.lastActivity
   * is only seeded once and drifts). Skips records that are currently hydrated
   * in memory; archived records are never touched (listActive excludes them).
   */
  purgeStaleOverlordSessionFiles(maxAgeMs = 2 * 24 * 60 * 60 * 1000): number {
    const now = Date.now();
    const liveOvrIds = new Set<string>();
    for (const s of this.sessions.values()) {
      if (s.overlordId) liveOvrIds.add(s.overlordId);
    }
    const cutoff = now - maxAgeMs;
    let removed = 0;
    for (const rec of sessionStore.listActive()) {
      if (liveOvrIds.has(rec.overlordId)) continue;
      let newest = -Infinity;
      for (const h of rec.lineage?.history ?? []) {
        const tp = h.transcriptPath ?? findTranscriptPath(rec.cwd, h.sessionId) ?? findTranscriptPathAnywhere(h.sessionId);
        if (!tp) continue;
        try {
          const st = fs.statSync(tp);
          if (st.mtimeMs > newest) newest = st.mtimeMs;
        } catch { /* missing transcript — counts as unknown */ }
      }
      // No surviving transcript OR newest transcript older than cutoff → delete.
      if (newest === -Infinity || newest < cutoff) {
        sessionStore.remove(rec.overlordId);
        removed++;
      }
    }
    return removed;
  }

  /**
   * Periodic GC: remove internal haiku-worker sessions (pid=0, cwd inside ~/.claude).
   * Closed user sessions are intentionally NOT evicted here — they remain in
   * `this.sessions` so their rooms stay visible. On-disk records are pruned
   * separately by `purgeStaleOverlordSessionFiles` (2-day horizon).
   */
  cleanupStaleSessions(): void {
    let anyChanged = false;
    for (const [sessionId, session] of this.sessions) {
      // Remove haiku/internal worker sessions — they have pid=0 and cwd inside ~/.claude
      const cwdNorm = session.cwd.toLowerCase().replace(/\\/g, '/');
      if (cwdNorm.includes('/.claude/') && session.pid === 0) {
        clearSessionCaches(sessionId, session.transcriptPath, session.cwd);
        this.sessions.delete(sessionId);
        anyChanged = true;
      }
    }
    // Prune processSnapshot of PIDs that no longer exist (cap growth from fallback inserts).
    // Cheap guard: if snapshot is much larger than session count, refresh it.
    if (this.processSnapshot.size > 2000) {
      this.refreshProcessSnapshot();
    }
    // Sweep orphan query-worker session files (left behind if claudeQuery's
    // cleanup hook didn't fire — e.g. forced kill). Cheap: only a few files.
    sweepOrphanQueryWorkerFiles();
    if (anyChanged) this.onChange();
  }

  removePtySession(_sessionId: string): void {
    // No-op: sessions stay tracked in sessionStore as closed; markDeleted()
    // handles explicit removal when the user deletes a session.
  }

  getPtySessionIds(): string[] {
    return [...this.sessions.values()]
      .filter(s => s.sessionType === 'embedded')
      .map(s => s.sessionId);
  }

  getRootSessionId(sessionId: string): string {
    let current = sessionId;
    const visited = new Set<string>();
    while (true) {
      if (visited.has(current)) break; // cycle guard
      visited.add(current);
      const session = this.sessions.get(current);
      if (!session?.resumedFrom) break;
      current = session.resumedFrom;
    }
    return current;
  }

  getPtySessionsToResume(capturedIds?: ReadonlySet<string>): Array<{ sessionId: string; cwd: string; provider?: Session['provider']; providerSessionId?: string }> {
    return [...this.sessions.values()]
      .filter(s => s.state === 'closed' && s.sessionType !== 'raw' && s.sessionType !== 'note'
        && (s.sessionType === 'embedded' || capturedIds?.has(s.overlordId) || capturedIds?.has(s.sessionId)))
      .map(s => ({ sessionId: s.sessionId, cwd: s.cwd, provider: s.provider, providerSessionId: s.providerSessionId }));
  }

  /** Build the wire snapshot.
   *
   *  `focusOvrId` is the session the requesting client has open in its detail
   *  panel. Only that session carries `activityFeed` / `sessionHistory` — they
   *  are 75% of the payload combined and no other view reads them (cards use
   *  `lastMessage`). Omit the argument for a feedless snapshot. */
  getSnapshot(focusOvrId?: string): OfficeSnapshot {
    const _t0 = Date.now();
    const roomMap = new Map<string, Room>();
    // Per-snapshot memo (Tier 1 + Tier 2 from snapshot-cost plan): build the
    // plan index ONCE per tick instead of running artifactStore.listByOverlord
    // per session. With N=20+ sessions and 50+ plan artifacts this drops the
    // hot-path cost from O(N×M) to O(M+N).
    const plansByOvr = this.buildPlansByOvr();
    const _t1 = Date.now();

    // Dedupe by overlordId — keep only the entry whose sid matches the
    // store's `lineage.currentSessionId`. After a resume the in-memory map
    // can hold both the old sid (closed) and the new sid (waiting) for the
    // same ovr; rendering both produces duplicate room cards.
    //
    // Also derive replacedOvrIds in the same walk: an ovr record can carry
    // `replacedBy` while its in-memory Session.replacedBy is undefined (the
    // `addOrUpdate` literal at :760 rebuilds Session without preserving
    // persistent fields). The raw-map filter at line below would let that
    // record through; the Set check catches it. Self-referential replacedBy
    // is a known stale-state pattern (see composeSession :2238) — ignore.
    const liveSidByOvr = new Map<string, string>();
    const replacedOvrIds = new Set<string>();
    // Sessions shown in another room than their folder (moved, or running in a
    // worktree) — collected in the same walk, so grouping costs no extra store lookup per session.
    const roomCwdByOvr = new Map<string, string>();
    for (const rec of sessionStore.listActive()) {
      roomCwdByOvr.set(rec.overlordId, sessionRoomCwd(rec));
      if (rec.lineage?.currentSessionId) liveSidByOvr.set(rec.overlordId, rec.lineage.currentSessionId);
      if (rec.replacedBy && rec.replacedBy !== rec.lineage?.currentSessionId) {
        replacedOvrIds.add(rec.overlordId);
      }
    }
    for (const session of this.sessions.values()) {
      if (session.replacedBy) continue;
      if (session.overlordId && replacedOvrIds.has(session.overlordId)) continue;
      const liveSid = session.overlordId ? liveSidByOvr.get(session.overlordId) : undefined;
      if (liveSid && liveSid !== session.sessionId) continue;
      // Color is lineage-scoped; `setSessionColor` updates every live session
      // in the lineage at write time. No re-derivation needed here.
      const cwd = (session.overlordId && roomCwdByOvr.get(session.overlordId)) || homeRoomCwd(session);
      if (!roomMap.has(cwd)) {
        const slug = cwd.replace(/[\\:/]/g, '-').replace(/^-+/, '');
        roomMap.set(cwd, {
          id: slug,
          name: cwd.endsWith('haiku-worker') ? 'Overlord AI' : (path.basename(cwd) || cwd),
          cwd,
          sessions: [],
        });
      }
      roomMap.get(cwd)!.sessions.push(this.composeSession(session, plansByOvr, focusOvrId));
    }
    const _t2 = Date.now();

    // Surface every configured room even if it currently has no hydrated
    // sessions — the user should always see a room they own so they can spawn
    // a fresh session in it. We reverse-map slug → cwd via sessionStore (the
    // slug alone is lossy, but any OverlordSession that ever lived in the room
    // carries the original cwd).
    const configuredSlugs = new Set(listConfiguredRoomSlugs());
    if (configuredSlugs.size > 0) {
      const presentSlugs = new Set<string>();
      for (const cwd of roomMap.keys()) presentSlugs.add(slugForCwd(cwd));
      const missingSlugs = [...configuredSlugs].filter(s => !presentSlugs.has(s));
      if (missingSlugs.length > 0) {
        const slugToCwd = new Map<string, string>();
        for (const rec of sessionStore.listAll()) {
          // A worktree's old room stays away while its sessions are grouped.
          const home = homeRoomCwd(rec);
          const s = slugForCwd(home);
          if (!slugToCwd.has(s)) slugToCwd.set(s, home);
        }
        for (const slug of missingSlugs) {
          const cwd = slugToCwd.get(slug);
          if (!cwd || roomMap.has(cwd)) continue;
          roomMap.set(cwd, {
            id: cwd.replace(/[\\:/]/g, '-').replace(/^-+/, ''),
            name: path.basename(cwd) || cwd,
            cwd,
            sessions: [],
          });
        }
      }
    }

    const rooms = Array.from(roomMap.values());

    rooms.sort((a, b) => a.name.localeCompare(b.name));

    // Sort sessions within each room by startedAt
    for (const room of rooms) {
      room.sessions.sort((a, b) => a.startedAt - b.startedAt);
    }

    // Attach git branch + PR per room cwd. Per-session attribution is
    // intentionally NOT done here: branches/PRs live at the room level only.
    const activeCwds = new Set<string>();
    for (const room of rooms) {
      activeCwds.add(room.cwd);
      const branch = this.gitWatcher.watch(room.cwd);
      if (branch) {
        room.gitBranch = branch;
        const pr = this.prCache.get(room.cwd, branch);
        if (pr) room.pullRequest = pr;
        const prErr = this.prCache.getError(room.cwd, branch);
        if (prErr) room.gitWarning = `PR lookup: ${prErr}`;
        const repo = this.prCache.getRepo(room.cwd);
        if (repo) room.repo = repo;
        const aheadEntry = this.gitAheadCache.get(room.cwd);
        if (aheadEntry) {
          if (aheadEntry.ahead > 0) room.gitAhead = aheadEntry.ahead;
          if (aheadEntry.behind > 0) room.gitBehind = aheadEntry.behind;
          if (aheadEntry.dirty > 0) room.gitDirty = aheadEntry.dirty;
          // null = known to track nothing; absent = not read yet.
          room.gitUpstream = aheadEntry.upstream;
          if (aheadEntry.fetchedAt !== null) room.gitFetchedAt = aheadEntry.fetchedAt;
        }
      }
      const cfg = readRoomConfig(room.cwd);
      if (cfg.description) room.description = cfg.description;
      if (cfg.hidden) room.hidden = true;
      if (cfg.pins) room.pins = cfg.pins;
      if (cfg.answers) room.answers = answerHeads(cfg.answers);
      for (const s of room.sessions) for (const w of s.worktrees ?? []) activeCwds.add(w.path);
    }
    this.gitWatcher.retain(activeCwds);
    this.prCache.retain(activeCwds);
    const _t3 = Date.now();

    if (_t3 - _t0 > 100) {
      console.log(`[perf] getSnapshot stages: plansByOvr=${_t1 - _t0}ms compose=${_t2 - _t1}ms gitAttrib=${_t3 - _t2}ms total=${_t3 - _t0}ms sessions=${rooms.reduce((a, r) => a + r.sessions.length, 0)}`);
    }
    // Value = "hot": at least one live (non-closed) session references the key.
    // Hot keys with a still-moving status refresh on a 5m TTL instead of 1h.
    const allKeys = new Map<string, boolean>();
    const addKey = (k: string, live: boolean) => allKeys.set(k, (allKeys.get(k) ?? false) || live);
    for (const room of rooms) {
      let roomLive = false;
      for (const s of room.sessions) {
        const live = s.state !== 'closed';
        roomLive ||= live;
        if (s.jiraKeys) for (const k of s.jiraKeys) addKey(k, live);
        // Ticket pins get the same title/type/status as the session's Jira chips.
        if (s.pins) for (const p of s.pins) { const k = jiraKeyOfPin(p); if (k) addKey(k, live); }
      }
      if (room.pins) for (const p of room.pins) { const k = jiraKeyOfPin(p); if (k) addKey(k, roomLive); }
    }
    let jiraMeta: Record<string, JiraIssueMeta> | undefined;
    if (allKeys.size > 0) {
      const out: Record<string, JiraIssueMeta> = {};
      for (const [k, hot] of allKeys) {
        const m = getCachedJiraMeta(k, hot);
        if (m && (m.title || m.type || m.status)) out[k] = m;
      }
      if (Object.keys(out).length > 0) jiraMeta = out;
    }

    // PR refs attached to sessions → title/state for the chips. The room cwd is
    // passed as a hint so the free prHistoryStore path can resolve before any
    // network call happens.
    const allRefs = new Map<string, string>(); // ref → cwd hint
    for (const room of rooms) {
      for (const s of room.sessions) {
        if (!s.prRefs) continue;
        for (const r of s.prRefs) if (!allRefs.has(r)) allRefs.set(r, room.cwd);
      }
      // Room PR pins are not in any session's prRefs; their cards need meta too.
      if (room.pins) for (const p of room.pins) { const r = prRefOfPin(p); if (r && !allRefs.has(r)) allRefs.set(r, room.cwd); }
    }
    let prMeta: Record<string, PrRefMeta> | undefined;
    if (allRefs.size > 0) {
      const out: Record<string, PrRefMeta> = {};
      for (const [ref, cwd] of allRefs) {
        const m = this.prMetaCache.get(ref, cwd);
        if (m && (m.title || m.state || m.url)) out[ref] = m;
      }
      if (Object.keys(out).length > 0) prMeta = out;
    }
    this.prMetaCache.retain(new Set(allRefs.keys()));

    const settings = globalSettingsStore.get();
    return {
      rooms,
      updatedAt: new Date().toISOString(),
      bridgePath: this.bridgePath,
      platform: process.platform,
      settings: {
        ...settings,
        // Never expose the raw token to clients — same redaction as /api/settings.
        jiraApiToken: settings.jiraApiToken ? '***' : '',
      },
      jiraMeta,
      prMeta,
    };
  }

  getSession(sessionId: string): Session | undefined {
    return this.sessions.get(sessionId);
  }

  /** True iff this Session is replaced — either via its own in-memory flag OR
   *  via a non-self-referential `replacedBy` on its ovr record. The raw-map
   *  flag drifts (the addOrUpdate literal at :760 rebuilds Session without
   *  preserving persistent fields), so callers outside getSnapshot's hot
   *  path consult sessionStore as the canonical signal. One hashmap probe
   *  per call — fine for event-driven callers, NOT for per-tick loops. */
  private isReplacedOvr(s: Session): boolean {
    if (s.replacedBy) return true;
    if (!s.overlordId) return false;
    const rec = sessionStore.getByOverlordId(s.overlordId);
    return !!rec?.replacedBy && rec.replacedBy !== s.sessionId;
  }

  /** Live, non-replaced sessions. Cheap iterator for hot paths that previously
   *  built the full snapshot just to walk sessions (e.g. find-by-pid, clone-name
   *  uniqueness scan). No sessionStore projection / git / plan I/O. */
  listLiveSessions(): Session[] {
    const out: Session[] = [];
    for (const s of this.sessions.values()) {
      if (this.isReplacedOvr(s)) continue;
      out.push(s);
    }
    return out;
  }

  /** Find the first live session matching a pid. O(N) over live sessions but
   *  N is small and there is no per-session I/O. Replaces snapshot walks in
   *  `terminal:kill` etc. */
  findLiveSessionByPid(pid: number): Session | undefined {
    for (const s of this.sessions.values()) {
      if (this.isReplacedOvr(s)) continue;
      if (s.pid === pid) return s;
    }
    return undefined;
  }

  /** Drift-proof projected proposedName for a single session — sessionStore
   *  wins over live, mirroring `composeSession`. Used by hot paths that need
   *  the wire-format name without rebuilding the snapshot. */
  getProjectedProposedName(session: Session): string | undefined {
    return sessionStore.getByOverlordId(session.overlordId)?.proposedName ?? session.proposedName;
  }

  /** Is this cwd surfaced as a room by `getSnapshot()`? Mirrors the snapshot's
   *  room-discovery logic (live sessions ∪ persisted records ∪ configured
   *  slugs) without building the full snapshot. Used by API endpoints that
   *  gate on "known cwd" to prevent arbitrary path probing. */
  /** Every cwd currently surfaced as a room. Feeds `pathGuard`'s allowed-roots
   *  list, which scopes files *under* a room cwd — `isKnownRoomCwd` only
   *  answers for the cwd itself. */
  listKnownRoomCwds(): string[] {
    const out = new Set<string>();
    for (const s of this.sessions.values()) {
      if (this.isReplacedOvr(s)) continue;
      if (s.cwd) out.add(s.cwd);
    }
    for (const rec of sessionStore.listAll()) {
      if (rec.cwd) out.add(rec.cwd).add(homeRoomCwd(rec));
    }
    return [...out];
  }

  /** A live `git status` (the branch hover card) refreshes the room's cached
   *  ahead/behind/dirty at once, so the line beside the branch agrees with the
   *  card instead of lagging up to one 30 s sweep. */
  noteLiveGitStatus(cwd: string, s: { ahead: number; behind: number; upstream: string | null; dirty: number }): void {
    const prev = this.gitAheadCache.get(cwd);
    const fetchedAt = readLastFetch(cwd);
    if (prev && prev.ahead === s.ahead && prev.behind === s.behind && prev.upstream === s.upstream && prev.dirty === s.dirty && prev.fetchedAt === fetchedAt) return;
    this.gitAheadCache.set(cwd, { ...s, fetchedAt, cachedAt: Date.now() });
    this.onChange();
  }

  /** The worktree the session runs in and the ones it created that still exist,
   *  last used first. One that is the session's own room folder is not news and
   *  is left out. */
  private sessionWorktrees(session: Session): SessionWorktree[] {
    const roomCwd = this.roomCwdOf(session);
    const created = session.worktreePaths ?? [];
    const runsElsewhere = !!session.cwd && roomCwd !== session.cwd && !created.some(p => sameWorktreePath(p, session.cwd));
    if (created.length === 0 && !runsElsewhere) return [];
    return [...(runsElsewhere ? [session.cwd] : []), ...created]
      .filter(p => !sameWorktreePath(p, roomCwd) && isLinkedWorktreeOf(p, session.cwd))
      .reverse()
      .map(p => ({ path: p, name: path.basename(p), branch: this.gitWatcher.watch(p) }));
  }

  /** Every existing worktree created by a known session — the file browser may
   *  open these besides the room folders. */
  listSessionWorktreePaths(): string[] {
    const out = new Set<string>();
    for (const s of this.sessions.values()) {
      if (this.isReplacedOvr(s)) continue;
      for (const w of this.sessionWorktrees(s)) out.add(w.path);
    }
    return [...out];
  }

  isKnownRoomCwd(cwd: string): boolean {
    for (const s of this.sessions.values()) {
      if (this.isReplacedOvr(s)) continue;
      if (s.cwd === cwd) return true;
    }
    for (const rec of sessionStore.listAll()) {
      if (rec.cwd === cwd || homeRoomCwd(rec) === cwd) return true;
    }
    const slug = slugForCwd(cwd);
    return listConfiguredRoomSlugs().includes(slug);
  }

  /** Per-snapshot plan index. Built once at the top of `getSnapshot()` and passed
   *  to `composeSession()` so each session lookup is O(1) instead of running an
   *  artifactStore scan per session. Pulled from `composeSession` rather than
   *  computing inline so other in-process consumers can build the wire-format
   *  Session shape without re-running the projection logic. */
  /** Plan METADATA only — `body` is deliberately excluded. Plan bodies dominated the
   *  snapshot (154KB of 350KB, most of it on closed sessions nobody was viewing) and
   *  were re-serialized at 5Hz to every client. The client fetches the body on demand
   *  via GET /api/artifacts/:artifactId when a plan pill is opened. */
  private buildPlansByOvr(): Map<string, PlanSummary> {
    const out = new Map<string, PlanSummary>();
    for (const a of artifactStore.list('plan')) {
      if (a.status === 'archived') continue;
      const cur = out.get(a.overlordId);
      if (!cur || a.updatedAt.localeCompare(cur.updatedAt) > 0) {
        out.set(a.overlordId, {
          artifactId: a.artifactId,
          title: a.title,
          status: a.status,
          claudePlanToolUseId: a.claudePlanToolUseId,
          updatedAt: a.updatedAt,
        });
      }
    }
    return out;
  }

  /** Single projector for the wire-format `Session`. **Authoritative reader of
   *  persistent fields from sessionStore** — overrides live copies so client
   *  snapshots are drift-proof regardless of what live carries. Live can still
   *  have stale persistent fields (writers haven't all migrated yet), but
   *  clients see the truth from disk.
   *
   *  Persistent fields routed through sessionStore: proposedName, color, slug,
   *  model, intent, sessionType, provider, providerSessionId,
   *  resumedFrom, replacedBy, bridgePipeName, bridgeMarker, historyOnly,
   *  review. (lastActivity / lastMessage stay live —
   *  transcript-derived.)
   *
   *  Also folds in latestPlan (per-snapshot memo), PTY-liveness, and trims
   *  activityFeed to the tail visible without scrolling.
   *
   *  `focusOvrId` gates the two heavy per-session fields. At N=84 sessions
   *  `activityFeed` was 70.9% of a 419KB snapshot and `sessionHistory` another
   *  4.1%, yet both render only in the detail panel — for one session at a time.
   *  Unfocused sessions get `hasActivity` instead, which is all the cards need. */
  private composeSession(
    session: Session,
    plansByOvr: Map<string, PlanSummary>,
    focusOvrId?: string,
  ): Session {
    const overlord = sessionStore.getByOverlordId(session.overlordId);
    const latestPlan = plansByOvr.get(session.overlordId);
    const needsPty = session.sessionType === 'embedded' && session.overlordId;
    // Match sessionId too: the client's selection is normally an ovrId, but it
    // falls back to a raw sessionId for pre-ovrId hashes and pending pty ids.
    // A focus that silently matches nothing means an empty detail panel.
    const focused = focusOvrId !== undefined
      && (session.overlordId === focusOvrId || session.sessionId === focusOvrId);
    const dropFeed = session.state === 'closed' || !focused;
    const trimmedFeed = dropFeed ? undefined : trimActivityFeed(session.activityFeed);
    const trimmedSubs = trimSubagentFeeds(session.subagents);
    const feedChanged = trimmedFeed !== session.activityFeed;
    const subsChanged = trimmedSubs !== session.subagents;

    const out: Session = { ...session };
    if (overlord) {
      // Persistent fields: sessionStore wins. Use coalescing so a missing
      // overlord field doesn't wipe a live fallback (e.g. transient hydration
      // gaps between addOrUpdate and the first sessionStore.patch).
      out.proposedName = overlord.proposedName ?? session.proposedName;
      out.color = overlord.color ?? session.color;
      out.icon = overlord.icon ?? session.icon;
      out.deskSpan = overlord.deskSpan;
      out.group = overlord.group;
      if (overlord.starred) out.starred = true;
      if (overlord.pendingStop) out.pendingStop = overlord.pendingStop;
      out.pins = overlord.pins;
      out.views = overlord.views;
      const waiting = viewAttentionCount(overlord.views);
      if (waiting > 0) out.viewAttention = waiting;
      out.slug = overlord.slug ?? session.slug;
      out.model = overlord.model ?? session.model;
      out.intent = overlord.intent ?? session.intent;
      out.sessionType = overlord.sessionType ?? session.sessionType;
      out.provider = overlord.provider ?? session.provider;
      out.claudeAuthMode = overlord.claudeAuthMode ?? session.claudeAuthMode;
      out.providerSessionId = overlord.providerSessionId ?? session.providerSessionId;
      out.resumedFrom = overlord.resumedFrom ?? session.resumedFrom;
      // Strip self-referential replacedBy (record claims it was replaced by
      // itself — a stale write from an old transferSessionState). Otherwise
      // getSnapshot's `if (replacedBy) continue` permanently hides the session.
      const candidateReplacedBy = overlord.replacedBy ?? session.replacedBy;
      out.replacedBy = candidateReplacedBy === session.sessionId ? undefined : candidateReplacedBy;
      out.bridgePipeName = overlord.bridgePipeName ?? session.bridgePipeName;
      out.bridgeMarker = overlord.bridgeMarker ?? session.bridgeMarker;
      out.historyOnly = overlord.historyOnly ?? session.historyOnly;
      const roomCwd = sessionRoomCwd(overlord);
      out.roomCwd = roomCwd !== session.cwd ? roomCwd : undefined;
      const home = homeRoomCwd(overlord);
      if (home !== session.cwd) out.homeRoomCwd = home;
      // Review is read through readReview so legacy `acknowledged: true` records
      // still surface as 'read'. A record with no marker must not resurrect a
      // live one, so fall back only when the record carries nothing.
      const persistedReview = readReview(overlord);
      if (persistedReview.review) {
        out.review = persistedReview.review;
      }
      out.jiraKeys = overlord.jiraKeys ?? session.jiraKeys;
      out.prRefs = overlord.prRefs ?? session.prRefs;
      out.prRefsAuthored = overlord.prRefsAuthored ?? session.prRefsAuthored;
      out.branches = overlord.branches ?? session.branches;
      out.skillsUsed = overlord.skillsUsed ?? session.skillsUsed;
    }
    delete out.worktreePaths;
    const worktrees = this.sessionWorktrees(session);
    if (worktrees.length > 0) out.worktrees = worktrees;
    if (latestPlan) out.latestPlan = latestPlan;
    // Finished cards render only in the detail panel; the worker pill needs the running ones.
    if (!focused && session.backgroundProgress?.some(p => p.status !== 'running')) {
      out.backgroundProgress = runningProgressOnly(session.backgroundProgress);
    }
    if (needsPty) out.ptyAlive = this.hasLivePtyFn(session.overlordId);
    // The transcript lacks pending AskUserQuestion tool_uses until they're
    // answered (Claude writes the tool_use + answer together), so a live
    // TUI question only exists in screenQuestion (set by permissionChecker).
    // Surface it as pendingQuestion here — addOrUpdate's fallback never
    // re-runs for embedded sessions with no raw record to poll.
    // When both exist the screen wins: it alone knows the caret row and what is
    // already ticked or typed. Answering from the transcript copy assumes a fresh
    // menu, so arrows land on the wrong row and typed text ends up queued.
    if (session.screenQuestion) {
      out.pendingQuestion = session.screenQuestion;
    }
    // A transcript-derived question the screen says is no longer on the menu: the
    // TUI moved on, so its options can't be clicked through any more. Flag it so
    // the UI renders it read-only instead of pretending the keystrokes will land.
    // Not gated on out.pendingQuestion: the interactive prompt is also rendered from a
    // trailing unanswered AskUserQuestion in the activity feed, which outlives
    // pendingQuestion. The flag means "screen shows no menu", full stop.
    // Not for Antigravity: the screen reader knows only Claude's menu, and agy's
    // question comes from its transcript, which clears it once answered.
    if (!session.screenQuestion && session.screenQuestionAbsent === true && session.provider !== 'antigravity') {
      out.questionStale = true;
    }
    // Newest user-message timestamp from the UNTRIMMED feed. The client confirms
    // optimistic "queued" echoes against this — deriving it from the 30-item tail
    // fails in long tool-heavy turns where the user message is evicted while its
    // answer stays, leaving the echo stuck after the AskUserQuestion.
    if (session.activityFeed) {
      const userTs = newestUserMessageTs(session.activityFeed);
      if (userTs) out.lastUserMessageTs = userTs;
      // For the list's hover card: your newest message and who spoke last.
      // Harness lines (`<…>`, tool results) are not you; empty ones are skipped.
      for (let i = session.activityFeed.length - 1; i >= 0; i--) {
        const item = session.activityFeed[i];
        if (item.kind !== 'message' || !item.content?.trim()) continue;
        if (item.role === 'assistant') {
          out.lastSpeaker ??= 'agent';
          // The agent's newest message for the card: a short head and a longer
          // tail — the end (result, question) matters more than the start.
          if (out.lastAgentText === undefined) {
            const text = item.content.trim();
            out.lastAgentText = headAndTail(text);
          }
          continue;
        }
        if (item.role === 'user' && !item.content.trimStart().startsWith('<')) {
          out.lastSpeaker ??= 'user';
          out.lastUserText = item.content.trim().slice(0, 300);
          break;
        }
      }
    }
    if (feedChanged) {
      out.activityFeed = trimmedFeed;
      if (session.activityFeed && (!trimmedFeed || trimmedFeed.length < session.activityFeed.length)) {
        out.feedTruncated = true;
      }
    }
    if (subsChanged && trimmedSubs) out.subagents = trimmedSubs;
    // Cards can't test `activityFeed.length` any more — it isn't sent unless this
    // session is focused. `hasActivity` is the scalar they actually needed (it
    // gates the Clone action in Room.tsx) and costs ~5 bytes.
    out.hasActivity = (session.activityFeed?.length ?? 0) > 0;
    if (!focused) {
      // Detail-panel-only, and heavy: 4.1% of the snapshot across all sessions.
      out.sessionHistory = undefined;
    }
    // Never read by the client (verified: zero references outside types).
    out.transcriptPath = undefined;
    // The Summary tab keeps the full history even when the feed tail is trimmed.
    // Send history only for the focused session, not every room on every tick.
    out.summaryHistory = focused
      ? session.sideItems?.map(i => ({ content: i.content, timestamp: i.timestamp! })).reverse()
      : undefined;
    const lastSide = session.sideItems?.at(-1);
    out.lastSummary = lastSide ? { content: lastSide.content, timestamp: lastSide.timestamp! } : undefined;
    out.sideItems = undefined;
    return out;
  }

  /** Exposed so on-demand git-status endpoint can share the single PR cache. */
  getPrCache(): PrCache {
    return this.prCache;
  }

  getPrHistoryStore(): PrHistoryStore {
    return this.prHistoryStore;
  }

  /**
   * Find a session by pid, optionally gated on startedAt matching.
   *
   * The startedAt guard prevents a false /clear detection when a new PTY
   * process transiently writes the parent sessionId (during `claude --resume`).
   * A real in-place /clear preserves startedAt; a second resume or pid reuse
   * has a different startedAt. Callers doing /clear detection MUST pass
   * startedAt; callers that genuinely need any pid match may omit it.
   */
  findSessionByPid(pid: number, excludeSessionId: string, startedAt?: number): Session | undefined {
    for (const session of this.sessions.values()) {
      if (session.pid !== pid) continue;
      if (session.sessionId === excludeSessionId) continue;
      if (startedAt !== undefined && session.startedAt !== startedAt) continue;
      return session;
    }
    return undefined;
  }

  getAllSessionIds(): string[] {
    return Array.from(this.sessions.keys());
  }

  /** Iterate over every in-memory Session. Used by external healers (boot
   *  bridge reconnect) that need to scan for sessions in unusual states. */
  getAllSessions(): Session[] {
    return Array.from(this.sessions.values());
  }

  /** Default avatar color for new sessions. */
  private static readonly DEFAULT_COLOR = 'hsl(30, 75%, 55%)';

  /** Look up the color for a session by claudeSessionId. Resolves ovrId internally. */
  sessionColor(sessionId: string): string {
    const ovrId = this.sessions.get(sessionId)?.overlordId;
    return ovrId ? this.sessionColorByOvrId(ovrId) : StateManager.DEFAULT_COLOR;
  }

  /** Look up the color for an ovrId directly — reads the canonical `OverlordSession.color`. */
  sessionColorByOvrId(ovrId: string): string {
    return sessionStore.getByOverlordId(ovrId)?.color ?? StateManager.DEFAULT_COLOR;
  }

  /** Set a custom color for a session (keyed by its ovrId) and persist to OverlordSession. */
  setSessionColor(sessionId: string, color: string): boolean {
    let rec = sessionStore.getBySessionId(sessionId);
    const live = this.sessions.get(sessionId);
    if (!rec && live) rec = sessionStore.ensureFromLive(live);
    if (!rec) return false;
    sessionStore.patch(rec.overlordId, { color });
    // Propagate to every live session sharing this ovrId so snapshots are
    // consistent without waiting for the next re-derivation tick.
    for (const s of this.sessions.values()) {
      if (s.overlordId === rec.overlordId) s.color = color;
    }
    this.onChange();
    return true;
  }

  /** Set the avatar icon for a session (keyed by its ovrId) and persist to
   *  OverlordSession. Pass 'user' to reset — stored as undefined (the default). */
  /** Per-session voice override. An empty object clears it, so the session
   *  falls back to the global voiceInput settings. */
  setSessionVoiceOverride(sessionId: string, override: Partial<VoiceInputConfig>): boolean {
    let rec = sessionStore.getBySessionId(sessionId);
    const live = this.sessions.get(sessionId);
    if (!rec && live) rec = sessionStore.ensureFromLive(live);
    if (!rec) return false;
    const next = Object.keys(override).length > 0 ? override : undefined;
    sessionStore.patch(rec.overlordId, { voiceOverride: next });
    for (const s of this.sessions.values()) {
      if (s.overlordId === rec.overlordId) s.voiceOverride = next;
    }
    this.onChange();
    return true;
  }

  /** Set the desk card's grid size, or `null` to go back to auto-sizing (the
   *  card takes the rows its content needs). An explicit 1×1 is kept — it is
   *  a user choice, not the default. Lives on the OverlordSession record, so it
   *  survives restart and archive. */
  setDeskSpan(sessionId: string, span: DeskSpan | null): boolean {
    let rec = sessionStore.getBySessionId(sessionId);
    const live = this.sessions.get(sessionId);
    if (!rec && live) rec = sessionStore.ensureFromLive(live);
    if (!rec) return false;
    const next = span ? { w: span.w, h: span.h } : undefined;
    sessionStore.patch(rec.overlordId, { deskSpan: next });
    this.onChange();
    return true;
  }

  /** File a session under a group in the side room list, or `null` to ungroup.
   *  Lives on the OverlordSession record, so it survives restart and archive. */
  setSessionGroup(sessionId: string, group: string | null): boolean {
    let rec = sessionStore.getBySessionId(sessionId);
    const live = this.sessions.get(sessionId);
    if (!rec && live) rec = sessionStore.ensureFromLive(live);
    if (!rec) return false;
    sessionStore.patch(rec.overlordId, { group: group ?? undefined });
    this.onChange();
    return true;
  }

  /** Star or unstar a session. On the OverlordSession record, like `group`, so
   *  it follows the lineage across /clear, resume and restart. */
  setSessionStarred(sessionId: string, starred: boolean): boolean {
    let rec = sessionStore.getBySessionId(sessionId);
    const live = this.sessions.get(sessionId);
    if (!rec && live) rec = sessionStore.ensureFromLive(live);
    if (!rec) return false;
    sessionStore.patch(rec.overlordId, { starred: starred || undefined });
    this.onChange();
    return true;
  }

  /** Ask to close / archive a session once it stops working; null cancels. */
  setPendingStop(sessionId: string, action: PendingStopAction | null): boolean {
    let rec = sessionStore.getBySessionId(sessionId) ?? sessionStore.getByOverlordId(sessionId);
    const live = this.sessions.get(sessionId);
    if (!rec && live) rec = sessionStore.ensureFromLive(live);
    if (!rec) return false;
    sessionStore.patch(rec.overlordId, { pendingStop: action ? { action, at: Date.now() } : undefined });
    this.onChange();
    return true;
  }

  /** Replace a session's pinned links (OverlordSession record, survives restart). */
  setSessionPins(ovrId: string, pins: Pin[]): boolean {
    const prev = sessionStore.getByOverlordId(ovrId);
    if (!prev) return false;
    // Ticket and PR pins are the session's hand-picked tickets / PRs: they lead
    // jiraKeys / prRefs. A removed pin takes its key along — the next transcript
    // scan re-adds it if the conversation itself names it.
    const removedKeys = new Set(pinnedJiraKeys({ pins: prev.pins }) ?? []);
    for (const k of pinnedJiraKeys({ pins }) ?? []) removedKeys.delete(k);
    const removedRefs = new Set((pinnedPrRefs({ pins: prev.pins }) ?? []).map(prRefKey));
    for (const r of pinnedPrRefs({ pins }) ?? []) removedRefs.delete(prRefKey(r));
    const next = { pins: pins.length ? pins : undefined, jiraKeysPinned: prev.jiraKeysPinned, prRefsPinned: prev.prRefsPinned };
    const live = [...this.sessions.values()].find(s => s.overlordId === ovrId);
    const baseKeys = (live?.jiraKeys ?? prev.jiraKeys)?.filter(k => !removedKeys.has(k));
    const baseRefs = (live?.prRefs ?? prev.prRefs)?.filter(r => !removedRefs.has(prRefKey(r)));
    const jiraKeys = orderJiraKeys(mergeJiraKeys(baseKeys, undefined, prev.jiraKeysDismissed, pinnedJiraKeys(next)), sanitizeTicketOrder(prev.ticketOrder));
    const prRefs = mergePrRefs(baseRefs, undefined, prev.prRefsDismissed, pinnedPrRefs(next));
    sessionStore.patch(ovrId, { pins: next.pins, jiraKeys, prRefs });
    if (live) { live.jiraKeys = jiraKeys; live.prRefs = prRefs; }
    this.onChange();
    return true;
  }

  /** Replace a session's pinned views (record + snapshot). */
  setSessionViews(ovrId: string, views: SessionView[], removed = false, closed?: SessionView[]): boolean {
    if (!sessionStore.getByOverlordId(ovrId)) return false;
    // A removal also sets the floor below which message markers are ignored, so
    // the next transcript re-read does not bring the removed view back.
    sessionStore.patch(ovrId, {
      views: views.length ? views : undefined,
      ...(removed ? { viewsClearedAt: Date.now() } : {}),
      ...(closed ? { closedViews: closed.length ? closed : undefined } : {}),
    });
    this.onChange();
    return true;
  }

  /** The newest `<!--ovr:view id-->` block with this id in the session's
   *  loaded feed — a removed marker view's own text, to bring it back. */
  findMessageViewBlock(ovrId: string, surfaceId: string): { title?: string; markdown: string } | undefined {
    const sid = this.sessionsByOvrId.get(ovrId);
    const feed = sid ? this.sessions.get(sid)?.activityFeed : undefined;
    for (let i = (feed?.length ?? 0) - 1; i >= 0; i--) {
      const item = feed![i];
      if (item.kind !== 'message' || item.role !== 'assistant' || !item.content.includes('ovr:view')) continue;
      const block = parseViewBlocks(item.content).reverse().find(b => b.surfaceId === surfaceId);
      if (block) return { title: block.title, markdown: block.markdown };
    }
    return undefined;
  }

  /** Marker blocks (`<!--ovr:view id-->`) in the agent's messages become
   *  Markdown views. A block replaces the view only when its message is newer
   *  than the view, so re-reading the transcript tail (boot, every tick) never
   *  resurrects a view the user removed or a push replaced. */
  private syncMessageViews(session: Session): void {
    const feed = session.activityFeed;
    if (!session.overlordId || !feed) return;
    let views: SessionView[] | undefined;
    let changed = false;
    for (const item of feed) {
      if (item.kind !== 'message' || item.role !== 'assistant' || !item.content.includes('ovr:view')) continue;
      const at = item.timestamp ? Date.parse(item.timestamp) : NaN;
      if (!Number.isFinite(at)) continue;
      if (at <= (this.viewMarkerSeen.get(session.overlordId) ?? 0)) continue;
      const rec = sessionStore.getByOverlordId(session.overlordId);
      if (!rec) return;
      this.viewMarkerSeen.set(session.overlordId, at);
      if (at <= (rec.viewsClearedAt ?? 0)) continue;
      views ??= rec.views;
      for (const block of parseViewBlocks(item.content)) {
        const prev = views?.find(v => v.surfaceId === block.surfaceId);
        if (prev && prev.updatedAt >= at) continue;
        const next = replaceView(views, {
          surfaceId: block.surfaceId, component: 'Markdown', title: (block.title ?? block.surfaceId).slice(0, 60),
          attention: block.attention, data: { markdown: block.markdown },
        }, 'message', at);
        if ('error' in next) continue;
        views = next.views;
        changed = true;
      }
    }
    if (changed && views) sessionStore.patch(session.overlordId, { views });
  }

  /** Replace a room's pinned links (room-config file). */
  /** Rooms a session can be moved to — the ones in the office right now. */
  listRooms(): Array<RoomRef & { sessionCount: number; repo?: string; gitBranch?: string; groups: string[] }> {
    return this.getSnapshot().rooms.map(r => ({ id: r.id, name: r.name, cwd: r.cwd, sessionCount: r.sessions.length, repo: r.repo, gitBranch: r.gitBranch, groups: [...new Set(r.sessions.flatMap(s => s.group ? [s.group] : []))] }));
  }

  /**
   * Show a session in another room (`room`: id, folder or name), or back in its
   * own (`null`). Logical only: the process keeps running in its `cwd`; only
   * the `roomCwd` override on the overlord record changes, so it survives
   * /clear, resume and restart.
   */
  moveSessionToRoom(ovrId: string, room: string | null, group?: string | null):
    | { ok: true; overlordId: string; room: RoomRef; home: boolean }
    | { ok: false; status: 404 | 409; error: string; candidates?: RoomRef[] } {
    const rec = sessionStore.getByOverlordId(ovrId);
    if (!rec || rec.archive) return { ok: false, status: 404, error: 'session not found' };
    const rooms = this.listRooms();
    const homeCwd = homeRoomCwd(rec);
    const refOf = (cwd: string): RoomRef => rooms.find(r => r.cwd === cwd)
      ?? { id: slugForCwd(cwd), name: path.basename(cwd) || cwd, cwd };
    // A session grouped under its repo may still ask for its worktree's own room.
    const targets: RoomRef[] = rooms.some(r => r.cwd === rec.cwd) ? rooms : [...rooms, refOf(rec.cwd)];
    let target: RoomRef;
    if (room === null) {
      target = refOf(homeCwd);
    } else {
      const m = matchRoom(targets, room);
      if ('candidates' in m) {
        return m.candidates.length === 0
          ? { ok: false, status: 404, error: `no room matches "${room}"` }
          : { ok: false, status: 409, error: `"${room}" matches ${m.candidates.length} rooms — use the id or folder`, candidates: m.candidates };
      }
      target = m.room;
    }
    if (typeof group === 'string' && !rooms.find(r => r.cwd === target.cwd)?.groups.includes(group)) {
      return { ok: false, status: 409, error: 'The selected group no longer exists in this room. Reopen Move to room to refresh.' };
    }
    const home = target.cwd === homeCwd;
    // One durable write and broadcast: clients never see the destination with
    // the old group before the chosen one is applied. Omitted group preserves it.
    sessionStore.patch(rec.overlordId, {
      roomCwd: home ? undefined : target.cwd,
      ...(group !== undefined ? { group: group ?? undefined } : {}),
    });
    this.onChange();
    return { ok: true, overlordId: rec.overlordId, room: { id: target.id, name: target.name, cwd: target.cwd }, home };
  }

  /** A room's stored config changed outside this class (hidden flag): send
   *  the snapshot now rather than with the next unrelated change, so every
   *  device sees a room hidden or shown as it happens. */
  roomConfigChanged(): void {
    this.onChange();
  }

  setRoomPins(cwd: string, pins: Pin[]): void {
    writeRoomConfig(cwd, { ...readRoomConfig(cwd), pins: pins.length ? pins : undefined });
    this.onChange();
  }

  /** False when the write did not reach the disk (writeRoomConfig swallows errors). */
  setRoomAnswers(cwd: string, answers: RoomAnswer[]): boolean {
    const next = answers.length ? answers : undefined;
    writeRoomConfig(cwd, { ...readRoomConfig(cwd), answers: next });
    if (readRoomConfig(cwd).answers !== next) return false;
    this.onChange();
    return true;
  }

  setSessionIcon(sessionId: string, icon: WorkerIcon): boolean {
    let rec = sessionStore.getBySessionId(sessionId);
    const live = this.sessions.get(sessionId);
    if (!rec && live) rec = sessionStore.ensureFromLive(live);
    if (!rec) return false;
    const next = icon === 'user' ? undefined : icon;
    sessionStore.patch(rec.overlordId, { icon: next });
    for (const s of this.sessions.values()) {
      if (s.overlordId === rec.overlordId) s.icon = next;
    }
    this.onChange();
    return true;
  }

  /**
   * Rename a session. Updates the durable OverlordSession.proposedName and the
   * live Session so the next snapshot carries the new name. Accepts both live
   * and archived sessions — archived records patch through sessionStore only.
   * Pass an empty string to clear the name.
   *
   * sessionStore (OverlordSession) is the durable write path for proposedName.
   */
  setSessionName(sessionId: string, name: string): boolean {
    const trimmed = name.trim();
    const next = trimmed.length > 0 ? trimmed : undefined;

    let rec = sessionStore.getBySessionId(sessionId);
    const live = this.sessions.get(sessionId);
    if (!rec && live) rec = sessionStore.ensureFromLive(live);
    if (!rec) return false;

    // A manual rename overrides any sentinel still sitting in the transcript.
    // Stamp it as already-applied so the dedupe in applyTitleSentinelIfPresent
    // suppresses it — otherwise the insert path would revive it on next boot.
    sessionStore.patch(rec.overlordId, { proposedName: next, autoTitleWords: undefined, ...titleStampForRename(rec) });
    if (live) {
      live.proposedName = next;
      this.onChange();
    }
    return true;
  }

  /** Title from the first words of the first typed message, for a session
   *  spawned with `autoTitleWords`. One-shot: the field is dropped once applied.
   *  `text` stands in for the transcript where there is none (OpenCode). */
  applyAutoTitle(sessionId: string, text?: string): void {
    const rec = sessionStore.getBySessionId(sessionId);
    const words = rec?.autoTitleWords;
    if (!rec || !words) return;
    const live = this.sessions.get(sessionId);
    const transcriptPath = text === undefined && live ? resolveTranscriptPath(live) : undefined;
    const messages = text !== undefined ? [text]
      : transcriptPath ? readConversation(transcriptPath).filter(e => e.role === 'user' && !e.interrupt).map(e => e.text)
      : [];
    for (const message of messages) {
      if (isSyntheticUserText(message)) continue;
      const title = titleFromFirstWords(message, words);
      if (!title) continue;
      const nextName = nextNameForTitle(rec.proposedName, title);
      sessionStore.patch(rec.overlordId, { proposedName: nextName, autoTitleWords: undefined });
      if (live) {
        live.proposedName = nextName;
        this.onChange();
      }
      log('info', 'Title set from the first words', { sessionId, sessionName: nextName });
      return;
    }
  }

  /** Detect `<<overlord:title>>...<</overlord:title>>` in the latest assistant text
   *  and rename the session. With Step 3 in place (addOrUpdate now reads
   *  proposedName from sessionStore.getByOverlordId before falling back), live
   *  no longer drifts from disk — so a single titleSentinel-text dedupe is
   *  sufficient. */
  private applyTitleSentinelIfPresent(sessionId: string, lastMessage: string | undefined): void {
    const title = parseTitleSentinel(lastMessage);
    if (!title) return;
    const rec = sessionStore.getBySessionId(sessionId);
    if (!rec) return;
    if (rec.titleSentinel === title) return;
    const nextName = nextNameForTitle(rec.proposedName, title);
    sessionStore.patch(rec.overlordId, { titleSentinel: title, proposedName: nextName, autoTitleWords: undefined });
    const live = this.sessions.get(sessionId);
    if (live) {
      live.proposedName = nextName;
      this.onChange();
    }
    log('info', 'Title set via sentinel', { sessionId, sessionName: nextName });
  }

  /**
   * One-shot migration: if the legacy `data/colors.json` exists, fold every
   * entry into the matching OverlordSession record, then remove the file.
   * Idempotent — safe to run on every boot until the file disappears.
   */
  private migrateLegacyColors(): void {
    try {
      if (!fs.existsSync(this.legacyColorsFile)) return;
      const data = JSON.parse(fs.readFileSync(this.legacyColorsFile, 'utf-8')) as Record<string, string>;
      let merged = 0;
      for (const [ovrId, color] of Object.entries(data)) {
        const rec = sessionStore.getByOverlordId(ovrId);
        if (!rec) continue;
        if (rec.color === color) continue;
        sessionStore.patch(ovrId, { color });
        merged++;
      }
      fs.unlinkSync(this.legacyColorsFile);
      if (merged > 0) console.log(`[migrate] merged ${merged} legacy color overrides into OverlordSession records`);
    } catch (err) {
      console.warn('[migrate] legacy colors.json migration failed:', (err as Error).message);
    }
  }

  /**
   * Re-hydrate a previously archived session back into stateManager.sessions
   * after unarchive. Caller must have already restored the transcript into
   * ~/.claude/projects and moved the sessionStore record back to active.
   *
   * Clears the deleted blocklist entry (archive's deleteSession path added it),
   * loads transcript state, and inserts as 'closed' so it renders in the room.
   */
  /**
   * On boot, load every non-archived OverlordSession into `this.sessions` as a
   * closed worker. Transcripts may be absent — that's fine, the room just gets
   * an idle card and the user can resume or delete it. Skips records on the
   * deleted blocklist.
   */
  private hydrateAllActiveSessions(): void {
    // Backfill shadow links for every known sessionId in every lineage —
    // catches existing installs and re-links anything Claude hasn't yet
    // deleted. ensureShadow is idempotent and silent on missing originals.
    for (const rec of sessionStore.listActive()) {
      for (const h of rec.lineage?.history ?? []) {
        const original = findTranscriptPath(rec.cwd, h.sessionId) ?? findTranscriptPathAnywhere(h.sessionId);
        if (original) ensureShadow(rec.overlordId, h.sessionId, original);
      }
    }
    for (const rec of sessionStore.listActive()) {
      const sid = rec.lineage?.currentSessionId;
      if (!sid) continue;
      if (this.sessions.has(sid)) continue;
      if (this.isDeleted(sid)) continue;
      // Hydrate every active record, even if its transcript can't be resolved.
      // External tools (Claude itself) can delete a `.jsonl` mid-lineage — e.g.
      // after /clear the pre-clear transcript sometimes vanishes. Dropping the
      // record on boot loses linked artifacts (plans, colors, titles) with no
      // recovery path. `rehydrateFromSessionStore` already tolerates a missing
      // transcript — it just omits transcriptState.
      try { this.rehydrateFromSessionStore(sid); } catch { /* swallow — one bad record shouldn't block boot */ }
    }
  }

  private buildSessionStats() {
    const active = sessionStore.listActive();
    const archived = sessionStore.listArchived();

    const rooms: Record<string, { active: number; archived: number; total: number; snapshotBytes: number }> = {};
    for (const rec of active) {
      const name = path.basename(rec.cwd) || rec.cwd;
      rooms[name] ??= { active: 0, archived: 0, total: 0, snapshotBytes: 0 };
      rooms[name].active++;
      rooms[name].total++;
    }
    for (const rec of archived) {
      const name = path.basename(rec.cwd) || rec.cwd;
      rooms[name] ??= { active: 0, archived: 0, total: 0, snapshotBytes: 0 };
      rooms[name].archived++;
      rooms[name].total++;
    }

    // Measure each room's serialized snapshot size
    const snap = this.getSnapshot();
    for (const room of snap.rooms) {
      const name = path.basename(room.cwd) || room.cwd;
      if (rooms[name]) rooms[name].snapshotBytes = Buffer.byteLength(JSON.stringify(room));
    }

    let transcriptsOnDisk = 0;
    const projectsDir = path.join(os.homedir(), '.claude', 'projects');
    if (fs.existsSync(projectsDir)) {
      try {
        for (const slug of fs.readdirSync(projectsDir)) {
          const slugDir = path.join(projectsDir, slug);
          try {
            if (!fs.statSync(slugDir).isDirectory()) continue;
            transcriptsOnDisk += fs.readdirSync(slugDir).filter(f => f.endsWith('.jsonl')).length;
          } catch { /* skip unreadable dirs */ }
        }
      } catch { /* ignore */ }
    }

    const toKB = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;
    const totalSnapshotSize = toKB(Buffer.byteLength(JSON.stringify(snap)));

    return {
      sessions: {
        total: active.length + archived.length,
        active: active.length,
        archived: archived.length,
        inMemory: this.sessions.size,
      },
      transcriptsOnDisk,
      totalSnapshotSize,
      rooms: Object.fromEntries(
        Object.entries(rooms).sort(([a], [b]) => a.localeCompare(b)).map(([name, { snapshotBytes, ...r }]) => [
          name,
          { ...r, snapshotSize: toKB(snapshotBytes) },
        ])
      ),
    };
  }

  getStats() {
    return this.buildSessionStats();
  }

  private logBootSummary(): void {
    const stats = this.buildSessionStats();
    console.log(
      `[boot] sessions: ${stats.sessions.total} total (${stats.sessions.active} active, ${stats.sessions.archived} archived) | in-memory: ${stats.sessions.inMemory} | transcripts on disk: ${stats.transcriptsOnDisk}`
    );
    const roomLines = Object.entries(stats.rooms)
      .map(([name, c]) => `  ${name}: ${c.total} (${c.active} active, ${c.archived} archived)`);
    if (roomLines.length > 0) console.log('[boot] rooms:\n' + roomLines.join('\n'));
  }

  rehydrateFromSessionStore(sessionId: string): Session | null {
    const rec = sessionStore.getBySessionId(sessionId);
    if (!rec) return null;

    this.undelete(sessionId);

    // Both lookups key on a Claude session UUID under ~/.claude/projects, so a
    // managed-provider session (codex writes to ~/.codex/sessions under an id
    // of its own) only ever resolves via the path stored on its lineage entry.
    const storedTranscriptPath = rec.lineage.history.find(h => h.sessionId === sessionId)?.transcriptPath;
    const stored = storedTranscriptPath && fs.existsSync(storedTranscriptPath) ? storedTranscriptPath : undefined;
    // Managed providers: the stored rollout wins. A ~/.claude/projects file
    // under their sid is a stray link, and reading the rollout through that
    // path parses it as an (empty) Claude transcript.
    const managed = isManagedProvider(rec.provider);
    const transcriptPath = (managed ? managedProviderTranscript(rec.provider, stored, rec.providerSessionId) : undefined)
      ?? findTranscriptPath(rec.cwd, sessionId)
      ?? findTranscriptPathAnywhere(sessionId)
      ?? stored;
    if (transcriptPath) ensureShadow(rec.overlordId, sessionId, transcriptPath);

    let transcriptState: ReturnType<typeof readTranscriptState> | null = null;
    if (transcriptPath) {
      try { transcriptState = readTranscriptState(transcriptPath); } catch { /* ignore */ }
    }

    const existing = this.sessions.get(sessionId);
    if (existing) {
      // A note has no process to outlive — only the user closes it.
      existing.state = existing.sessionType === 'note' && !rec.noteClosed ? 'waiting' : 'closed';
      if (transcriptState?.lastActivity) existing.lastActivity = transcriptState.lastActivity;
      this.onChange();
      return existing;
    }

    const startedAt = rec.startedAt ?? Date.now();
    const session: Session = {
      sessionId,
      overlordId: rec.overlordId,
      sessionHistory: rec.lineage.history.map(h => ({ sessionId: h.sessionId, attachedAt: h.attachedAt })),
      provider: rec.sessionType === 'note' ? undefined : (rec.provider ?? 'claude'),
      providerSessionId: rec.providerSessionId,
      pid: 0,
      cwd: rec.cwd,
      startedAt,
      state: rec.sessionType === 'note' && !rec.noteClosed ? 'waiting' : 'closed',
      lastActivity: transcriptState?.lastActivity
        ?? (rec.sessionType === 'note' ? rec.lastActivity : undefined)
        ?? new Date(startedAt).toISOString(),
      lastMessage: transcriptState?.lastMessage ?? rec.lastMessage,
      activityFeed: transcriptState?.activityFeed,
      model: transcriptState?.model ?? rec.model,
      inputTokens: transcriptState?.inputTokens,
      contextWindow: transcriptState?.contextWindow,
      compactCount: transcriptState?.compactCount,
      isCompacting: false,
      proposedName: rec.proposedName,
      sessionType: rec.sessionType,
      // Not persisted — re-derived from the transcript head on every boot.
      ...(transcriptPath ? readTeammate(sessionId, transcriptPath) : undefined),
      color: rec.color,
      icon: rec.icon,
      subagents: [],
      resumedFrom: rec.resumedFrom,
      // Drop self-referential replacedBy — a record whose currentSessionId
      // equals its replacedBy is its own successor; honoring it would hide
      // the session from snapshots forever (`getSnapshot` skips replaced).
      replacedBy: rec.replacedBy === sessionId ? undefined : rec.replacedBy,
      bridgePipeName: rec.bridgePipeName,
      bridgeMarker: rec.bridgeMarker,
      transcriptPath: transcriptPath ?? undefined,
      intent: rec.intent,
      jiraKeys: orderJiraKeys(mergeJiraKeys(rec.jiraKeys, transcriptState?.jiraKeys, rec.jiraKeysDismissed, pinnedJiraKeys(rec)), sanitizeTicketOrder(rec.ticketOrder)),
      prRefsAuthored: mergeWorkRefs(rec.prRefsAuthored, transcriptState?.prRefsAuthored, prRefKey, rec.prRefsDismissed),
      branches: mergeWorkRefs(rec.branches, transcriptState?.branches, branchRefKey),
      worktreePaths: mergeWorktrees(rec.worktreePaths, transcriptState?.worktreeEvents, p => isLinkedWorktreeOf(p, rec.cwd)),
      prRefs: mergePrRefs(rec.prRefs, transcriptState?.prRefs, rec.prRefsDismissed, pinnedPrRefs(rec), rec.prRefsAuthored),
      ...readReview(rec),
      historyOnly: rec.historyOnly,
      loadedAt: Date.now(),
    };

    this.sessions.set(sessionId, session);
    this.sessionsByOvrId.set(rec.overlordId, sessionId);
    // Boot hydration is the other insert path that never reaches
    // refreshTranscript's `changed` branch — a closed session's transcript is
    // frozen, so without this its title sentinel would never apply.
    if (shouldApplyTitleOnInsert(rec, session.lastMessage)) {
      this.applyTitleSentinelIfPresent(sessionId, session.lastMessage);
    }
    this.onChange();
    return session;
  }

  async loadClosedSessionsFromTranscripts(): Promise<void> {
    const t0 = Date.now();
    const projectsDir = path.join(os.homedir(), '.claude', 'projects');
    if (!fs.existsSync(projectsDir)) return;

    const slugDirs = fs.readdirSync(projectsDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name)
      // Overlord's own queries are never shown; thousands of them once took 20 s here.
      .filter(name => !isWorkerProjectSlug(name));
    let scanned = 0, skippedAge = 0, loaded = 0;

    for (const slug of slugDirs) {
      const slugDir = path.join(projectsDir, slug);
      let files: string[];
      try {
        files = fs.readdirSync(slugDir);
      } catch { continue; }

      for (const file of files) {
        // Only top-level UUID .jsonl files (not subagent subdirs)
        if (!file.endsWith('.jsonl')) continue;
        const sessionId = file.replace('.jsonl', '');
        if (!/^[0-9a-f-]{36}$/.test(sessionId)) continue;

        // Skip sessions already in state (active sessions)
        if (this.sessions.has(sessionId)) continue;

        // Skip sids already owned by some OverlordSession's lineage (current or
        // historical). Without this, a sid that has been resumed past (so it's
        // in `lineage.history` but no longer `currentSessionId`) gets re-minted
        // here as a new ovr — producing duplicate "twin" rooms (repro: OV Cedar).
        if (sessionStore.resolveOverlordId(sessionId)) continue;

        // Skip sessions that are predecessors of already-known resumed sessions
        let isResumedPredecessor = false;
        for (const existing of this.sessions.values()) {
          if (existing.resumedFrom === sessionId) {
            isResumedPredecessor = true;
            break;
          }
        }
        if (isResumedPredecessor) continue;

        // Skip sessions that were explicitly deleted by the user
        if (this.isDeleted(sessionId)) continue;

        const transcriptPath = path.join(slugDir, file);
        scanned++;
        try {
          // Fast skip: don't read files not modified in the last 24 hours.
          // stat.mtime is cheap; readFileSync on 1000+ files is the OOM culprit.
          const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
          try {
            const stat = fs.statSync(transcriptPath);
            if (stat.mtime < oneDayAgo) { skippedAge++; continue; }
          } catch { continue; }

          // Read only the first few lines for cwd + startedAt (NOT the whole file)
          const headBuf = Buffer.alloc(4096);
          const fd = fs.openSync(transcriptPath, 'r');
          const bytesRead = fs.readSync(fd, headBuf, 0, 4096, 0);
          fs.closeSync(fd);
          const headLines = headBuf.subarray(0, bytesRead).toString('utf-8').split('\n');

          let cwd: string | undefined;
          let startedAt = 0;
          for (const line of headLines.slice(0, 10)) {
            if (!line.trim()) continue;
            try {
              const entry = JSON.parse(line);
              if (!cwd && entry.cwd) { cwd = entry.cwd as string; }
              if (!startedAt && entry.timestamp) { startedAt = new Date(entry.timestamp).getTime(); }
              if (cwd && startedAt) break;
            } catch { continue; }
          }
          if (!cwd) continue;

          // Skip internal Overlord worker sessions (cwd is inside ~/.claude/)
          const cwdNorm = cwd.toLowerCase().replace(/\\/g, '/');
          if (cwdNorm.includes('/.claude/')) continue;

          // Read transcript state (reads only tail of file)
          const transcriptState = readTranscriptState(transcriptPath);

          // Skip sessions inactive for more than 24 hours (double-check via transcript content)
          if (transcriptState.lastActivity && new Date(transcriptState.lastActivity) < oneDayAgo) continue;

          const proposedName = readProposedName(sessionId, transcriptPath);
          const teammate = readTeammate(sessionId, transcriptPath);
          const subagents = readSubagents(cwd, sessionId, transcriptPath);

          const recoveredOvrId = this.generateOvrId();
          this.sessionsByOvrId.set(recoveredOvrId, sessionId);
          const color = this.sessionColorByOvrId(recoveredOvrId);
          const session: Session = {
            sessionId,
            overlordId: recoveredOvrId,
            provider: 'claude',
            providerSessionId: undefined,
            pid: 0,
            cwd,
            startedAt,
            state: 'closed',
            lastActivity: transcriptState.lastActivity,
            lastMessage: transcriptState.lastMessage,
            activityFeed: transcriptState.activityFeed,
            model: transcriptState.model,
            inputTokens: transcriptState.inputTokens,
            contextWindow: transcriptState.contextWindow,
            compactCount: transcriptState.compactCount,
            isCompacting: false,
            proposedName,
            ideName: undefined,
            sessionType: 'plain', // historical recovery — can't verify IDE parentage
            ...teammate,
            color,
            subagents,
            needsPermission: false,
            transcriptPath,
            loadedAt: Date.now(),
          };

          this.sessions.set(sessionId, session);
          loaded++;
        } catch {
          // Skip unreadable transcripts
          continue;
        }
      }
    }

    console.log(`[startup] loadClosedSessions: ${Date.now() - t0}ms | scanned=${scanned} skippedAge=${skippedAge} loaded=${loaded} total=${this.sessions.size}`);
    if (this.sessions.size > 0) {
      this.onChange();
    }
  }

  /** Delete transcript files not modified in 7+ days and not used by any active session.
   *  Worker transcripts (see isWorkerProjectSlug) use a 1-day TTL. */
  async cleanupStaleTranscripts(): Promise<void> {
    const projectsDir = path.join(os.homedir(), '.claude', 'projects');
    if (!fs.existsSync(projectsDir)) return;

    const STALE_MS = 7 * 24 * 60 * 60 * 1000;
    const WORKER_STALE_MS = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const activeIds = new Set(this.sessions.keys());
    let deleted = 0;
    let kept = 0;

    const slugDirs = fs.readdirSync(projectsDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name);

    for (const slug of slugDirs) {
      const isWorkerSlug = isWorkerProjectSlug(slug);
      const cutoff = now - (isWorkerSlug ? WORKER_STALE_MS : STALE_MS);
      const slugDir = path.join(projectsDir, slug);
      let files: string[];
      try { files = fs.readdirSync(slugDir); } catch { continue; }

      for (const file of files) {
        if (!file.endsWith('.jsonl')) continue;
        const sessionId = file.replace('.jsonl', '');
        if (!/^[0-9a-f-]{36}$/.test(sessionId)) continue;

        // Never delete transcripts for active/known sessions
        if (activeIds.has(sessionId)) { kept++; continue; }

        const filePath = path.join(slugDir, file);
        try {
          const stat = fs.statSync(filePath);
          if (stat.mtimeMs > cutoff) { kept++; continue; }
          fs.unlinkSync(filePath);
          // Also remove subagent dir if it exists
          const subagentDir = path.join(slugDir, sessionId);
          if (fs.existsSync(subagentDir)) {
            fs.rmSync(subagentDir, { recursive: true, force: true });
          }
          deleted++;
        } catch { /* skip unreadable */ }
      }
    }

    if (deleted > 0) {
      console.log(`[cleanup] deleted ${deleted} stale transcripts (workers>1d, others>7d), kept ${kept}`);
    }
  }

  private readIdeInfo(cwd: string): { name: string; idePid: number } | undefined {
    const ideDir = path.join(os.homedir(), '.claude', 'ide');
    let dirMtime = 0;
    try {
      dirMtime = fs.statSync(ideDir).mtimeMs;
    } catch {
      return undefined;
    }
    const normalizedCwd = normalizePath(cwd);
    const cacheKey = `${ideDir}|${normalizedCwd}`;
    const cached = this.ideNameCache.get(cacheKey);
    if (cached && cached.mtimeMs === dirMtime) return cached.result;

    let result: { name: string; idePid: number } | undefined;
    try {
      const files = fs.readdirSync(ideDir);
      for (const file of files) {
        if (!file.endsWith('.lock')) continue;
        try {
          const content = fs.readFileSync(path.join(ideDir, file), 'utf-8');
          const data = JSON.parse(content) as { workspaceFolders?: string[]; ideName?: string; pid?: number };
          if (data.ideName && Array.isArray(data.workspaceFolders) && data.pid) {
            const match = data.workspaceFolders.some(
              (folder) => normalizePath(folder) === normalizedCwd
            );
            if (match) {
              result = { name: data.ideName, idePid: data.pid };
              break;
            }
          }
        } catch {
          // skip
        }
      }
    } catch {
      // ignore
    }
    if (this.ideNameCache.size >= StateManager.IDE_NAME_CACHE_CAP) {
      // FIFO eviction: drop the oldest insertion (Map iteration order)
      const firstKey = this.ideNameCache.keys().next().value;
      if (firstKey !== undefined) this.ideNameCache.delete(firstKey);
    }
    this.ideNameCache.set(cacheKey, { mtimeMs: dirMtime, result });
    return result;
  }

  /** Check if sessionPid is a direct child of idePid (max 3 levels).
   *  Stops early if node.exe is found in the chain — that means Overlord
   *  is the intermediary, so the session was NOT launched by the IDE.
   *  Uses the process snapshot for fast lookups (no per-PID OS calls). */
  private isChildOfIde(sessionPid: number, idePid: number): boolean {
    let current = sessionPid;
    for (let i = 0; i < 3; i++) {
      const info = this.processSnapshot.get(current) ?? this.getProcessInfoFallback(current);
      if (!info || info.parentPid === 0) return false;
      if (info.name.startsWith('node')) return false;
      if (info.parentPid === idePid) return true;
      current = info.parentPid;
    }
    return false;
  }

  private static readonly IDE_PROCESS_NAMES: Record<string, string> = {
    'idea64.exe': 'IntelliJ IDEA',
    'idea.exe': 'IntelliJ IDEA',
    'code.exe': 'VS Code',
    'clion64.exe': 'CLion',
    'clion.exe': 'CLion',
    'webstorm64.exe': 'WebStorm',
    'webstorm.exe': 'WebStorm',
    'pycharm64.exe': 'PyCharm',
    'pycharm.exe': 'PyCharm',
    'rider64.exe': 'Rider',
    'rider.exe': 'Rider',
    'goland64.exe': 'GoLand',
    'goland.exe': 'GoLand',
    'datagrip64.exe': 'DataGrip',
    'datagrip.exe': 'DataGrip',
  };

  /** Walk the parent process chain (up to 6 hops) to detect a known IDE ancestor.
   *  Returns the IDE display name if found, undefined otherwise.
   *  Uses the process snapshot for fast lookups (no per-PID OS calls). */
  private detectIdeFromProcessChain(pid: number): string | undefined {
    const memo = this.ideNameByPid.get(pid);
    if (memo !== undefined) return memo ?? undefined;
    const resolved = this.detectIdeFromProcessChainUncached(pid);
    if (resolved === undefined && this.ancestryPendingPids.has(pid)) return undefined; // not known yet
    this.ideNameByPid.set(pid, resolved ?? null);
    return resolved;
  }

  private detectIdeFromProcessChainUncached(pid: number): string | undefined {
    let current = pid;
    for (let i = 0; i < 6; i++) {
      const info = this.processSnapshot.get(current) ?? this.getProcessInfoFallback(current);
      if (!info || info.parentPid === 0) return undefined;
      const ideName = StateManager.IDE_PROCESS_NAMES[info.name];
      if (ideName) return ideName;
      current = info.parentPid;
    }
    return undefined;
  }

  /** Check if sessionPid was spawned by Overlord (node.exe in parent chain within 2 hops).
   *  Uses the process snapshot for fast lookups (no per-PID OS calls). */
  private isSpawnedByOverlord(sessionPid: number): boolean {
    let current = sessionPid;
    for (let i = 0; i < 2; i++) {
      const info = this.processSnapshot.get(current) ?? this.getProcessInfoFallback(current);
      if (!info || info.parentPid === 0) return false;
      // Check the parent process name — Overlord runs as node.exe
      const parentName = (this.processSnapshot.get(info.parentPid) ?? this.getProcessInfoFallback(info.parentPid))?.name ?? '';
      if (parentName === 'node' || parentName === 'node.exe' || parentName.startsWith('node ')) return true;
      current = info.parentPid;
    }
    return false;
  }

  /** Windows only: is a link of this pid's parent chain missing from the snapshot
   *  and not known to be a dead process? */
  private isAncestryPending(pid: number): boolean {
    if (process.platform !== 'win32') return false;
    let current = pid;
    for (let i = 0; i < 6 && current > 0; i++) {
      const info = this.processSnapshot.get(current);
      if (!info) {
        const missAt = this.processInfoMisses.get(current);
        return missAt === undefined || Date.now() - missAt >= 60_000;
      }
      if (StateManager.IDE_PROCESS_NAMES[info.name]) return false;
      current = info.parentPid;
    }
    return false;
  }

  /** Re-read the process list off the main thread and then settle `pid`.
   *  Single-flight, at most one run per PROCESS_SNAPSHOT_MIN_GAP_MS. */
  private requestProcessSnapshot(pid: number): void {
    this.ancestryPendingPids.add(pid);
    if (this.processSnapshotScheduled) return;
    this.processSnapshotScheduled = true;
    const wait = Math.max(0, this.processSnapshotAge + PROCESS_SNAPSHOT_MIN_GAP_MS - Date.now());
    const timer = setTimeout(() => {
      // Pids that arrive while the list is being read may be missing from it.
      const batch = [...this.ancestryPendingPids];
      exec(WINDOWS_PROCESS_LIST_CMD, { encoding: 'utf-8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
        this.processSnapshotScheduled = false;
        this.processSnapshotAge = Date.now();
        const map = err ? undefined : parseWindowsProcessList(stdout);
        if (map && map.size > 0) this.applyProcessSnapshot(map, batch);
        const next = this.ancestryPendingPids.values().next().value;
        if (next !== undefined) this.requestProcessSnapshot(next);
      });
    }, wait);
    timer.unref?.();
  }

  /** Take over a fresh process list and settle the sessions that waited for it. */
  private applyProcessSnapshot(map: Map<number, { parentPid: number; name: string }>, batch: number[]): void {
    this.processSnapshot = map;
    const now = Date.now();
    for (const [pid, at] of this.processInfoMisses) {
      if (now - at >= 60_000) this.processInfoMisses.delete(pid);
    }
    for (const pid of this.ideNameByPid.keys()) {
      if (!map.has(pid)) this.ideNameByPid.delete(pid);
    }
    const settled = new Set(batch);
    for (const pid of batch) {
      this.ancestryPendingPids.delete(pid);
      // The link the walk stops at is a process that is gone: remember that.
      let current = pid;
      for (let i = 0; i < 6 && current > 0; i++) {
        const info = map.get(current);
        if (!info) { this.processInfoMisses.set(current, now); break; }
        current = info.parentPid;
      }
    }
    let changed = false;
    for (const session of this.sessions.values()) {
      if (session.state === 'closed' || !settled.has(session.pid)) continue;
      const ideInfo = this.readIdeInfo(session.cwd);
      const isIde = ideInfo != null && this.isChildOfIde(session.pid, ideInfo.idePid);
      const ideName = isIde ? ideInfo.name : this.detectIdeFromProcessChain(session.pid);
      let sessionType = session.sessionType;
      if (sessionType === 'plain' && isIde) sessionType = 'ide';
      else if (sessionType === 'embedded' && map.has(session.pid)
          && !(session.overlordId && this.hasLivePtyFn(session.overlordId))
          && !this.isSpawnedByOverlord(session.pid)) sessionType = isIde ? 'ide' : 'plain';
      if (session.ideName === ideName && session.sessionType === sessionType) continue;
      session.ideName = ideName;
      session.sessionType = sessionType;
      changed = true;
    }
    if (changed) this.onChange();
  }

  /** Fallback: query a single PID if it's not in the snapshot (process started after snapshot).
   *  Caches the result in the snapshot to avoid repeated lookups.
   *
   *  Misses are cached too. `execSync('ps -p …')` is a BLOCKING fork on the main
   *  thread, and the common caller is `addOrUpdate` — which fires on every
   *  chokidar session-file event, for sessions whose pid is usually long dead.
   *  Without a negative cache the same dead pid re-forked `ps` forever (1.5% of
   *  server CPU, all of it synchronous stall). Misses expire on a 60s TTL so pid
   *  reuse still resolves, and are dropped wholesale on a snapshot refresh. */
  private getProcessInfoFallback(pid: number): { parentPid: number; name: string } | null {
    if (this.processSnapshot.has(pid)) return this.processSnapshot.get(pid)!;
    const missAt = this.processInfoMisses.get(pid);
    if (missAt !== undefined && Date.now() - missAt < 60_000) return null;
    // One PowerShell per pid costs 1-3 s and freezes every terminal meanwhile;
    // the background snapshot (requestProcessSnapshot) answers instead.
    if (process.platform === 'win32') return null;
    try {
      let out: string;
      out = execSync(`ps -p ${pid} -o ppid=,comm=`, { encoding: 'utf-8', timeout: 2000 }).trim();
      if (out) {
        const match = out.match(/^\s*(\d+)\s+(.+)$/);
        if (match) out = `${match[1]}|${path.basename(match[2])}`;
        else out = '';
      }
      if (out) {
        const parts = out.split('|');
        if (parts.length >= 2) {
          const parentPid = parseInt(parts[0], 10);
          const name = parts[1].toLowerCase().trim();
          if (!isNaN(parentPid)) {
            const info = { parentPid, name };
            this.processSnapshot.set(pid, info);
            this.processInfoMisses.delete(pid);
            return info;
          }
        }
      }
    } catch { /* ignore */ }
    this.processInfoMisses.set(pid, Date.now());
    return null;
  }
}
