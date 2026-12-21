import express, { type Express } from 'express';
import * as fs from 'fs';
import type { Session } from '../types.js';
import { applyTrim, planTrim, transcriptBackupPath, type TrimPlanResult } from '../session/transcriptTrim.js';

/**
 * "Clear older than N days" for a Claude conversation.
 *
 *   GET  /api/sessions/:id/conversation-trim?days=7|30   preview, touches nothing
 *   POST /api/sessions/:id/conversation-trim  { days }   stop → back up → trim
 *
 * A running claude keeps its context in memory, so a live session is stopped
 * first. The server does not start it again: the client sends its usual
 * `terminal:resume` when the reply says `wasLive`.
 */

export const TRIM_DAYS = [7, 30] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const EXIT_WAIT_MS = 5_000;

export interface ConversationTrimDeps {
  /** By sessionId or overlordId. */
  getSession: (id: string) => Session | undefined;
  transcriptPath: (session: Session) => string | null;
  /** True when Overlord owns a live PTY for the session — the only kind it can resume. */
  hasPty: (ovrId: string) => boolean;
  /** Kill the session's PTY and mark it closed. */
  closeSession: (session: Session) => void;
  isPidAlive: (pid: number) => boolean;
  /** Drop cached transcript state after the file changed. */
  afterTrim: (session: Session, transcriptPath: string) => void;
  now?: () => number;
  exitWaitMs?: number;
}

type Reply = { status: number; body: Record<string, unknown> };

const REFUSAL_TEXT: Record<string, string> = {
  'nothing-older': 'Nothing in this conversation is that old',
  'everything-older': 'The whole conversation is older — use Clear',
};

function parseDays(raw: unknown): number | null {
  const n = Number(raw);
  return (TRIM_DAYS as readonly number[]).includes(n) ? n : null;
}

type Target = { session: Session; ovrId: string; path: string } | Reply;

function resolveTarget(deps: ConversationTrimDeps, id: string): Target {
  const session = deps.getSession(id);
  if (!session) return { status: 404, body: { error: 'session not found' } };
  if ((session.provider ?? 'claude') !== 'claude') return { status: 400, body: { error: 'only Claude conversations can be trimmed' } };
  if (session.sessionType === 'raw' || session.sessionType === 'note') return { status: 400, body: { error: 'not a conversation' } };
  const path = deps.transcriptPath(session);
  if (!path || !fs.existsSync(path)) return { status: 404, body: { error: 'transcript not found' } };
  return { session, ovrId: session.overlordId ?? session.sessionId, path };
}

function previewBody(result: TrimPlanResult): Record<string, unknown> {
  if (!result.ok) return { turnsRemoved: 0, reason: result.reason };
  const { turnsRemoved, turnsKept, oldestRemovedMs, firstKeptMs, keptHasCompactSummary } = result.plan;
  return { turnsRemoved, turnsKept, oldestRemovedMs, firstKeptMs, keptHasCompactSummary };
}

// A menu asks for both previews every time it opens; a transcript scan is not
// free. Keyed by file identity, so any write to the transcript misses.
const previewCache = new Map<string, TrimPlanResult>();
const PREVIEW_CACHE_MAX = 64;

async function cachedPlan(path: string, days: number, cutoffMs: number): Promise<TrimPlanResult> {
  const st = await fs.promises.stat(path);
  // Cutoff granularity of an hour: the preview is a hint, the POST re-plans.
  const key = `${path}|${st.size}|${st.mtimeMs}|${days}|${Math.floor(cutoffMs / 3_600_000)}`;
  const hit = previewCache.get(key);
  if (hit) return hit;
  const result = await planTrim(path, cutoffMs);
  if (previewCache.size >= PREVIEW_CACHE_MAX) previewCache.clear();
  previewCache.set(key, result);
  return result;
}

async function waitForExit(deps: ConversationTrimDeps, pid: number): Promise<boolean> {
  const deadline = Date.now() + (deps.exitWaitMs ?? EXIT_WAIT_MS);
  while (deps.isPidAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return true;
}

const inProgress = new Set<string>();

export async function previewConversationTrim(deps: ConversationTrimDeps, id: string, rawDays: unknown): Promise<Reply> {
  const days = parseDays(rawDays);
  if (days === null) return { status: 400, body: { error: `days must be one of: ${TRIM_DAYS.join(', ')}` } };
  const target = resolveTarget(deps, id);
  if ('status' in target) return target;
  const now = (deps.now ?? Date.now)();
  const result = await cachedPlan(target.path, days, now - days * DAY_MS);
  return { status: 200, body: { days, ...previewBody(result) } };
}

export async function trimConversation(deps: ConversationTrimDeps, id: string, rawDays: unknown): Promise<Reply> {
  const days = parseDays(rawDays);
  if (days === null) return { status: 400, body: { error: `days must be one of: ${TRIM_DAYS.join(', ')}` } };
  const target = resolveTarget(deps, id);
  if ('status' in target) return target;
  const { session, ovrId, path } = target;

  if (session.state === 'working' || session.state === 'thinking') {
    return { status: 409, body: { error: 'Session is busy', reason: 'busy' } };
  }
  const wasLive = session.state !== 'closed';
  if (wasLive && !deps.hasPty(ovrId)) {
    // Bridge / external terminal: Overlord could stop it but not start it again.
    return { status: 409, body: { error: 'Close the session first — it does not run in an Overlord terminal', reason: 'not-embedded' } };
  }
  if (inProgress.has(ovrId)) return { status: 409, body: { error: 'A trim is already running', reason: 'in-progress' } };

  inProgress.add(ovrId);
  try {
    const now = (deps.now ?? Date.now)();
    const result = await planTrim(path, now - days * DAY_MS);
    if (!result.ok) return { status: 409, body: { error: REFUSAL_TEXT[result.reason], reason: result.reason } };

    if (wasLive) {
      const pid = session.pid;
      deps.closeSession(session);
      if (pid > 0 && !(await waitForExit(deps, pid))) {
        // Closed but not gone: trimming under a live writer would be undone by
        // its next append. The session stays closed; nothing was changed.
        return { status: 500, body: { error: `claude (pid ${pid}) did not exit — nothing was trimmed`, wasLive } };
      }
    }

    const backupPath = transcriptBackupPath(ovrId, session.sessionId);
    try {
      await applyTrim(path, result.plan, backupPath);
    } catch (err) {
      console.error(`[conversation-trim] failed for ${session.sessionId.slice(0, 8)}:`, err);
      return { status: 500, body: { error: `Trim failed: ${(err as Error).message}`, wasLive, backupPath } };
    }
    deps.afterTrim(session, path);
    console.log(`[conversation-trim] ${session.sessionId.slice(0, 8)} days=${days} removed=${result.plan.turnsRemoved} kept=${result.plan.turnsKept} live=${wasLive}`);
    return {
      status: 200,
      body: { ok: true, days, wasLive, backupPath, sessionId: session.sessionId, cwd: session.cwd, ...previewBody(result) },
    };
  } finally {
    inProgress.delete(ovrId);
  }
}

export function registerConversationTrimRoutes(app: Express, deps: ConversationTrimDeps): void {
  app.get('/api/sessions/:id/conversation-trim', (req, res) => {
    void previewConversationTrim(deps, req.params.id, req.query.days)
      .then(r => res.status(r.status).json(r.body))
      .catch(err => res.status(500).json({ error: String(err) }));
  });

  app.post('/api/sessions/:id/conversation-trim', express.json(), (req, res) => {
    void trimConversation(deps, req.params.id, (req.body as { days?: unknown } | undefined)?.days)
      .then(r => res.status(r.status).json(r.body))
      .catch(err => res.status(500).json({ error: String(err) }));
  });
}
