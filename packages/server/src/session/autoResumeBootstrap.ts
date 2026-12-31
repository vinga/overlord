import type { StateManager } from './stateManager.js';
import { isManagedProvider } from '../types.js';
import type { PtyManager } from '../pty/ptyManager.js';
import type { PtyLinkageTracker } from './ptyLinkageTracker.js';
import { resolveResumableSessionId } from './transcriptReader.js';
import { restoreCanonicalFromShadow, SHADOW_ROOT_DIR } from './transcriptShadow.js';
import { buildOpencodeResumeArgs } from './opencodeSession.js';
import { buildCodexResumeArgs, scheduleCodexTranscriptCapture } from './codexSession.js';
import { buildAntigravityResumeArgs, scheduleAntigravityTranscriptCapture } from './antigravitySession.js';
import { sessionStore } from './sessionStore.js';
import type { LiveAtShutdownEntry } from './liveAtShutdownStore.js';
import * as fs from 'fs';

/** Resumes running at once. Each `claude --resume` redraws its whole
 *  conversation through the headless terminal on the main thread; 24 at once
 *  starved the event loop for ~60s (first transcript poll: 58.6s). */
export const RESUME_CONCURRENCY = 2;
/** A resumed PTY frees its slot once its output has been quiet this long… */
export const RESUME_QUIET_MS = 1500;
/** …or after this long at most (a TUI with a spinner never goes quiet). */
export const RESUME_CAP_MS = 12_000;

type ResumeItem = {
  sessionId: string; cwd: string; provider?: string; providerSessionId?: string;
  /** First message of the resumed process, passed as a CLI argument: typing it
   *  would race the TUI's start. Must not start with "-". */
  prompt?: string;
};

export interface AutoResumeDeps {
  stateManager: StateManager;
  ptyManager: PtyManager;
  ovrToPty: Map<string, string>;
  ptyToOvr: Map<string, string>;
  linkageTracker: PtyLinkageTracker;
  /** Sessions that had a live PTY at the previous shutdown, consumed once at
   *  boot. `null` = no capture (crash / kill -9) ⇒ resume nothing. */
  liveAtShutdown: LiveAtShutdownEntry[] | null;
  /** Announces a resumed Codex/OpenCode PTY to connected clients. Auto-resume
   *  runs after the first client connected, so the connect-time link replay
   *  missed it; claude PTYs are announced by the marker check instead. */
  broadcastRaw?: (msg: object) => void;
  /** Called whenever the set of not-yet-resumed sessions changes, with what is
   *  still pending (empty once the queue has drained). The caller persists it,
   *  so a server killed at any point leaves the remainder on disk. */
  onProgress?: (pending: LiveAtShutdownEntry[]) => void;
}

function announceManagedPty(deps: AutoResumeDeps, sessionId: string): void {
  deps.broadcastRaw?.({ type: 'terminal:linked', ovrId: sessionId, ptySessionId: sessionId, claudeSessionId: sessionId, replay: true });
}

/**
 * Re-spawn `claude --resume` for every embedded session that survived the
 * server restart. Triggered once on the first client WebSocket connection
 * (see wsHandler.ts) — not at boot, so the user's terminal output isn't lost
 * before they're connected to receive it.
 *
 * Per session:
 *  - opencode: spawn with provider-specific args, revive via stateManager
 *  - codex: `codex resume <providerSessionId>`, revive, re-link the new rollout.
 *    Must never reach the claude path — `claude --resume codex-…` starts an
 *    unrelated Claude session that then replaces the Codex card.
 *  - claude: resolve a resumable transcript (may fall back to ancestor sid),
 *    restore from shadow if needed, then spawn `claude --resume`. Reserve the
 *    lineage's existing ovrId against both marker and PID so the new sid
 *    re-joins the original OverlordSession instead of splitting off.
 */
export async function autoResumePtySessions(deps: AutoResumeDeps): Promise<void> {
  const { stateManager, ptyManager, ovrToPty, ptyToOvr, linkageTracker, liveAtShutdown: captured } = deps;
  // Only resume sessions that actually had a live PTY when the server shut
  // down — getPtySessionsToResume() returns every closed embedded session
  // ever, which would spawn a claude per stale card. The capture is written
  // by shutdown() and consumed once at boot; no capture (crash, kill -9,
  // pre-feature shutdown) means the live set is unknown, so resume nothing.
  if (captured === null) {
    console.log('[auto-resume] no shutdown capture found — skipping (only clean restarts auto-resume)');
    return;
  }
  const capturedSids = new Set(captured.map(e => e.sessionId));
  const capturedOvrs = new Set(captured.map(e => e.ovrId));
  // The shutdown capture proves PTY ownership even when an older spawn was
  // mistakenly persisted as plain before its name/PID linkage completed.
  const sessions = stateManager.getPtySessionsToResume(new Set([...capturedOvrs, ...capturedSids])).filter(({ sessionId }) =>
    capturedSids.has(sessionId) || capturedOvrs.has(sessionStore.resolveOverlordId(sessionId) ?? ''));
  const report = () => {
    try { deps.onProgress?.(pendingResumeEntries(captured)); } catch (err) { console.warn('[auto-resume] onProgress failed:', (err as Error).message); }
  };
  if (sessions.length === 0) {
    console.log('[auto-resume] no live-at-shutdown sessions to resume');
    // Nothing resumable: the queue is empty, not "not started yet".
    resumeProgress = new Map();
    report();
    return;
  }
  console.log(`[auto-resume] resuming ${sessions.length} of ${captured.length} live-at-shutdown session(s), ${RESUME_CONCURRENCY} at a time, most recent first`);
  const started = Date.now();
  const ordered = orderByRecency(sessions, deps);
  const ovrOf = (item: ResumeItem): string => sessionStore.resolveOverlordId(item.sessionId) ?? item.sessionId;
  resumeProgress = new Map(ordered.map(item => [ovrOf(item), 'queued' as const]));
  let n = 0;
  await runResumeQueue(ordered, {
    concurrency: RESUME_CONCURRENCY,
    // The user may have resumed it by hand while it waited in the queue.
    alreadyLive: (item) => {
      const live = hasLivePty(item.sessionId, deps);
      if (live) { resumeProgress?.delete(ovrOf(item)); report(); }
      return live;
    },
    resume: async (item) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      n++;
      // Resumed by hand during the yield above.
      if (hasLivePty(item.sessionId, deps)) { resumeProgress?.delete(ovrOf(item)); report(); return null; }
      console.log(`[auto-resume] ${n}/${ordered.length} resuming ${item.sessionId.slice(0, 8)}`);
      const ptyId = await resumeOne(item, deps);
      // Failed or skipped: not carried to the next boot, or it would be
      // retried on every restart.
      if (ptyId) resumeProgress?.set(ovrOf(item), Date.now());
      else resumeProgress?.delete(ovrOf(item));
      report();
      return ptyId;
    },
    settle: (ptyId) => waitForQuiet(ptyId, deps.ptyManager, RESUME_QUIET_MS, RESUME_CAP_MS),
  });
  console.log(`[auto-resume] done: ${ordered.length} session(s) in ${Math.round((Date.now() - started) / 1000)}s`);
  report();
  // The last spawns stay pending for the link grace window; report once more
  // when it has passed, so the caller sees the queue empty.
  const t = setTimeout(report, RESUME_LINK_GRACE_MS + 500);
  (t as { unref?: () => void }).unref?.();
}

/** A spawned `claude --resume` links to its ovrId only once the child reports
 *  in; until then it is missing from the live PTY set. Within this window a
 *  spawned session still counts as pending. */
export const RESUME_LINK_GRACE_MS = 20_000;

/** Per-ovrId progress of the running/finished queue: `'queued'` = not started,
 *  a number = spawn time. Absent = settled (already live, failed, skipped) or
 *  never resumable. `null` until auto-resume starts. */
let resumeProgress: Map<string, 'queued' | number> | null = null;

/** Test hook. */
export function setResumeProgressForTest(progress: Map<string, 'queued' | number> | null): void {
  resumeProgress = progress;
}

/**
 * Captured sessions auto-resume has not brought back yet — what `shutdown()`
 * must carry into the next capture besides the live PTY set:
 *  - auto-resume never started (no client connected yet): the whole capture;
 *  - started: sessions still queued, plus ones spawned under
 *    `RESUME_LINK_GRACE_MS` ago (possibly not linked, so not yet "live").
 */
export function pendingResumeEntries(
  captured: LiveAtShutdownEntry[] | null,
  now: number = Date.now(),
): LiveAtShutdownEntry[] {
  if (!captured) return [];
  if (!resumeProgress) return captured;
  const progress = resumeProgress;
  return captured.filter(e => {
    const state = progress.get(e.ovrId);
    return state === 'queued' || (typeof state === 'number' && now - state < RESUME_LINK_GRACE_MS);
  });
}

/** Bytes read from a transcript's end to find the last typed message. */
const TAIL_BYTES = 1024 * 1024;

/** Time of the last message a person typed into a Claude transcript (not a
 *  tool result, not a harness line such as `<task-notification>`), or 0. */
export function lastTypedMessageAt(transcriptPath: string): number {
  let text: string;
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return 0; }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"type":"user"')) continue;
    let d: { type?: string; isMeta?: boolean; timestamp?: string; message?: { content?: unknown } };
    try { d = JSON.parse(line); } catch { continue; }
    if (d.type !== 'user' || d.isMeta || !d.timestamp) continue;
    const c = d.message?.content;
    const typed = typeof c === 'string'
      ? c
      : Array.isArray(c) && !c.some((p: { type?: string }) => p?.type === 'tool_result')
        ? c.filter((p: { type?: string }) => p?.type === 'text').map((p: { text?: string }) => p.text ?? '').join(' ')
        : '';
    if (!typed.trim() || typed.trimStart().startsWith('<')) continue;
    const t = Date.parse(d.timestamp);
    if (Number.isFinite(t)) return t;
  }
  return 0;
}

/** The sessions you wrote in most recently come back first; then the rest by
 *  newest transcript (mtime — the freshness source, not `lastActivity`).
 *  Codex/opencode transcripts have no typed-message scan: mtime only. */
export function orderByRecency<T extends ResumeItem>(items: T[], deps: Pick<AutoResumeDeps, 'stateManager'>): T[] {
  const times = (item: T): { typed: number; mtime: number } => {
    try {
      const claude = !isManagedProvider(item.provider);
      const path = claude
        ? resolveResumableSessionId(item.sessionId, item.cwd)?.transcriptPath
        : (deps.stateManager as { getSession?: (sid: string) => { transcriptPath?: string } | undefined }).getSession?.(item.sessionId)?.transcriptPath;
      if (!path) return { typed: 0, mtime: 0 };
      return { typed: claude ? lastTypedMessageAt(path) : 0, mtime: fs.statSync(path).mtimeMs };
    } catch { return { typed: 0, mtime: 0 }; }
  };
  return items
    .map(item => ({ item, ...times(item) }))
    .sort((a, b) => (b.typed - a.typed) || (b.mtime - a.mtime))
    .map(({ item }) => item);
}

/** Pull items through `concurrency` workers. A worker resumes an item, then
 *  holds its slot until `settle` resolves for the spawned PTY. */
export async function runResumeQueue<T>(items: T[], opts: {
  concurrency: number;
  alreadyLive: (item: T) => boolean;
  resume: (item: T) => Promise<string | null>;
  settle: (ptyId: string) => Promise<void>;
}): Promise<void> {
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      if (opts.alreadyLive(item)) continue;
      const ptyId = await opts.resume(item);
      if (ptyId) await opts.settle(ptyId);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, worker));
}

/** Resolves when `ptyId` has produced no output for `quietMs`, after `capMs`,
 *  or when it exits — whichever comes first. */
export function waitForQuiet(
  ptyId: string,
  ptyManager: AutoResumeDeps['ptyManager'],
  quietMs: number,
  capMs: number,
): Promise<void> {
  const pm = ptyManager as unknown as {
    on?: (ev: string, fn: (...a: unknown[]) => void) => void;
    off?: (ev: string, fn: (...a: unknown[]) => void) => void;
  };
  if (typeof pm.on !== 'function' || typeof pm.off !== 'function') return Promise.resolve();
  return new Promise<void>(resolve => {
    let quiet: ReturnType<typeof setTimeout>;
    const done = () => {
      clearTimeout(quiet);
      clearTimeout(cap);
      pm.off!('output', onOutput);
      pm.off!('exit', onExit);
      resolve();
    };
    const onOutput = (id: unknown) => {
      if (id !== ptyId) return;
      clearTimeout(quiet);
      quiet = setTimeout(done, quietMs);
    };
    const onExit = (id: unknown) => { if (id === ptyId) done(); };
    quiet = setTimeout(done, quietMs);
    const cap = setTimeout(done, capMs);
    pm.on!('output', onOutput);
    pm.on!('exit', onExit);
  });
}

export function hasLivePty(sessionId: string, deps: Pick<AutoResumeDeps, 'ovrToPty' | 'ptyManager'>): boolean {
  const ovr = sessionStore.resolveOverlordId(sessionId) ?? sessionId;
  const ptyId = deps.ovrToPty.get(ovr) ?? deps.ovrToPty.get(sessionId);
  const pm = deps.ptyManager as unknown as { has?: (id: string) => boolean };
  return !!ptyId && typeof pm.has === 'function' && pm.has(ptyId);
}

/** The Claude session of a live PTY that already serves `sessionId`, revived if
 *  it still reads closed; null when there is none and a resume must spawn.
 *  Without this a resume click during the seconds a big conversation takes to
 *  load starts a second `claude --resume` on the same transcript. */
export function attachToLivePty(
  sessionId: string,
  deps: Pick<AutoResumeDeps, 'ovrToPty' | 'ptyManager' | 'stateManager'>,
): { ovrId: string; ptyId: string; pid: number; claudeSessionId: string } | null {
  if (!hasLivePty(sessionId, deps)) return null;
  const ovrId = sessionStore.resolveOverlordId(sessionId) ?? sessionId;
  const ptyId = (deps.ovrToPty.get(ovrId) ?? deps.ovrToPty.get(sessionId))!;
  // After a /clear the PTY runs a newer session of the same lineage: attach to
  // that one and leave the older one closed.
  const claudeSessionId = deps.stateManager.getActiveClaudeByOvr(ovrId)?.sessionId ?? sessionId;
  deps.stateManager.reviveClosedSession(claudeSessionId); // no-op unless closed
  return { ovrId, ptyId, pid: deps.ptyManager.getPid(ptyId) ?? 0, claudeSessionId };
}

/** Open one closed session on request (`ovr session open`), outside the boot
 *  queue. */
export async function openClosedSession(item: ResumeItem, deps: Omit<AutoResumeDeps, 'liveAtShutdown'>): Promise<string | null> {
  return resumeOne(item, { ...deps, liveAtShutdown: null });
}

/** Resume one session (provider-specific). Returns the spawned PTY id, or
 *  null when skipped or failed. */
async function resumeOne({ sessionId, cwd, provider, providerSessionId, prompt }: ResumeItem, deps: AutoResumeDeps): Promise<string | null> {
  const { stateManager, ptyManager, ovrToPty, ptyToOvr, linkageTracker } = deps;
  {
    if (provider === 'opencode') {
      try {
        ptyManager.spawn(sessionId, cwd, 220, 50, [...buildOpencodeResumeArgs(providerSessionId), ...(prompt ? ['--prompt', prompt] : [])], 'opencode');
        const pid = ptyManager.getPid(sessionId) ?? 0;
        stateManager.reviveManagedProviderSession(sessionId, pid);
        ovrToPty.set(sessionId, sessionId);
        ptyToOvr.set(sessionId, sessionId);
        announceManagedPty(deps, sessionId);
        console.log(`[auto-resume] resumed OpenCode PTY ${sessionId.slice(0, 8)}`);
        return sessionId;
      } catch (err) {
        console.warn(`[auto-resume] failed to resume OpenCode PTY for ${sessionId.slice(0, 8)}:`, err);
      }
      return null;
    }
    if (provider === 'antigravity') {
      try {
        ptyManager.spawn(sessionId, cwd, 220, 50, [...buildAntigravityResumeArgs(providerSessionId, sessionId), ...(prompt ? ['--prompt-interactive', prompt] : [])], 'agy');
        const pid = ptyManager.getPid(sessionId) ?? 0;
        stateManager.reviveManagedProviderSession(sessionId, pid);
        ovrToPty.set(sessionId, sessionId);
        ptyToOvr.set(sessionId, sessionId);
        scheduleAntigravityTranscriptCapture(stateManager, sessionId, { replaceExisting: true });
        announceManagedPty(deps, sessionId);
        console.log(`[auto-resume] resumed Antigravity PTY ${sessionId.slice(0, 18)}`);
        return sessionId;
      } catch (err) {
        console.warn(`[auto-resume] failed to resume Antigravity PTY for ${sessionId.slice(0, 18)}:`, err);
      }
      return null;
    }
    if (provider === 'codex') {
      try {
        // `codex resume` continues into a fresh rollout file; only rollouts
        // written after the spawn are candidates for re-linking.
        const startedAfterMs = Date.now() - 2_000;
        ptyManager.spawn(sessionId, cwd, 220, 50, [...buildCodexResumeArgs(providerSessionId, sessionId), ...(prompt ? [prompt] : [])], 'codex');
        const pid = ptyManager.getPid(sessionId) ?? 0;
        stateManager.reviveManagedProviderSession(sessionId, pid);
        ovrToPty.set(sessionId, sessionId);
        ptyToOvr.set(sessionId, sessionId);
        scheduleCodexTranscriptCapture(stateManager, sessionId, cwd, startedAfterMs, { replaceExisting: true });
        announceManagedPty(deps, sessionId);
        console.log(`[auto-resume] resumed Codex PTY ${sessionId.slice(0, 18)}`);
        return sessionId;
      } catch (err) {
        console.warn(`[auto-resume] failed to resume Codex PTY for ${sessionId.slice(0, 18)}:`, err);
      }
      return null;
    }
    // Claude --resume requires the transcript file to exist at
    // ~/.claude/projects/<slug>/<sessionId>.jsonl. If cleanupStaleTranscripts
    // (or archive/delete) removed it, spawning blindly just prints
    // "No conversation found" and exits. Skip and mark the session deleted so
    // it stops reappearing in the UI and is not retried on the next restart.
    const resolved = resolveResumableSessionId(sessionId, cwd);
    if (!resolved) {
      // Skip the resume but DO NOT delete the OverlordSession record. A
      // missing transcript on one sid doesn't invalidate the whole lineage:
      // the record may still hold artifacts (plans, color, title, history)
      // and the sid can become resolvable later (shadow link, restore, etc).
      // Past behavior of `markDeleted + sessionStore.removeBySessionId` was
      // the source of the OV Cedar disappearance — once a sid landed in
      // deleted-sessions.json, hydrate skipped it forever.
      console.warn(`[auto-resume] skipping ${sessionId.slice(0, 8)}: transcript missing (record retained)`);
      return null;
    }
    const effectiveResumeId = resolved.sessionId;
    if (effectiveResumeId !== sessionId) {
      console.log(`[auto-resume] ${sessionId.slice(0, 8)} jsonl missing — falling back to ancestor ${effectiveResumeId.slice(0, 8)}`);
    }
    // If the resolved transcript lives only in the shadow store, claude --resume
    // will start but its TUI cannot load the conversation (it looks at the
    // canonical project dir, not the shadow). Hard-link shadow → canonical so
    // the conversation loads. Without this, the input loop silently dies.
    if (resolved.transcriptPath.startsWith(SHADOW_ROOT_DIR)) {
      const ovr = sessionStore.getBySessionId(effectiveResumeId);
      if (ovr) {
        const restored = restoreCanonicalFromShadow(ovr.overlordId, effectiveResumeId, cwd);
        if (restored) {
          console.log(`[auto-resume] restored canonical transcript for ${effectiveResumeId.slice(0, 8)} from shadow`);
        } else {
          console.warn(`[auto-resume] failed to restore canonical for ${effectiveResumeId.slice(0, 8)}; --resume may not load`);
        }
      }
    }
    const ptySessionId = `pty-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      // Seed the marker→resumeTarget map BEFORE spawning. spawn returns once
      // the child claude is launched; that claude writes its `{pid}.json`
      // file, which sessionWatcher picks up via chokidar `add`, which calls
      // addOrUpdate — and consumePendingResumeByMarker must already see the
      // entry, otherwise the new sid gets a fresh ovr instead of attaching to
      // the original lineage.
      stateManager.trackPendingResumeByMarker(ptySessionId, effectiveResumeId);
      // Reserve the existing lineage's ovrId against this marker so the new
      // sid created by claude --resume re-joins instead of splitting off.
      const existingOvrId = sessionStore.resolveOverlordId(sessionId);
      if (existingOvrId) stateManager.reserveOvrIdForMarker(ptySessionId, existingOvrId);
      ptyManager.spawn(ptySessionId, cwd, 220, 50, ['--resume', effectiveResumeId, '--name', `___OVR:${ptySessionId}`, ...(prompt ? [prompt] : [])]);
      // Also reserve by PID once the child process exists. claude --resume
      // sometimes drops the --name marker from {pid}.json, so the marker
      // reservation can miss; PID always matches.
      if (existingOvrId) {
        const pid = ptyManager.getPid(ptySessionId);
        if (pid) stateManager.reserveOvrIdForPid(pid, existingOvrId);
        else ptyManager.once('pid-ready', (sid: string, p: number) => {
          if (sid === ptySessionId && p) stateManager.reserveOvrIdForPid(p, existingOvrId);
        });
      }
      // The PTY host is gone: spawn() reported it and started nothing.
      if (typeof ptyManager.has === 'function' && !ptyManager.has(ptySessionId)) return null;
      linkageTracker.trackResume(effectiveResumeId, { ptySessionId, timestamp: Date.now() });
      // Link and revive now, not when claude reports in: loading a long
      // conversation takes 10 s and more, and until then the session read
      // closed, inviting a second resume.
      const ovrId = existingOvrId ?? sessionId;
      ovrToPty.set(ovrId, ptySessionId);
      ptyToOvr.set(ptySessionId, ovrId);
      stateManager.reviveClosedSession(sessionId);
      deps.broadcastRaw?.({ type: 'terminal:linked', ovrId, ptySessionId, claudeSessionId: sessionId, replay: true });
      console.log(`[auto-resume] spawned PTY ${ptySessionId} for session ${sessionId.slice(0, 8)}`);
      return ptySessionId;
    } catch (err) {
      console.warn(`[auto-resume] failed to spawn PTY for ${sessionId.slice(0, 8)}:`, err);
    }
  }
  return null;
}
