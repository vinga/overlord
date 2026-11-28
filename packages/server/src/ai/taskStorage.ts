import { sessionStore } from '../session/sessionStore.js';
import { createHash } from 'crypto';
import type { ActivityItem, OverlordSession, SessionReview } from '../types.js';

// ── Review marker (read) ─────────────────────────────────────────────────────

export interface ReviewState {
  review?: SessionReview;
  reviewMessageKey?: string;
}

/** The last readable conversation message, independent of PTY redraws,
 * transcript mtimes, process ids and transient working/waiting states. */
export function reviewAfterMessages(current: ReviewState, feed?: readonly ActivityItem[]): ReviewState {
  if (current.review !== 'read') return {};
  let last: ActivityItem | undefined;
  for (let i = (feed?.length ?? 0) - 1; i >= 0; i--) {
    const item = feed![i];
    if (item.kind === 'message' && item.content.trim()) { last = item; break; }
  }
  if (!last) return current;
  const key = createHash('sha256').update(JSON.stringify([last.role, last.timestamp, last.content])).digest('hex');
  if (current.reviewMessageKey && current.reviewMessageKey !== key) return {};
  return { review: 'read', reviewMessageKey: key };
}

/** Fields of the removed "parked" marker. Old records may still carry them;
 *  every write clears them so they drain out of the store over time. */
const RETIRED_FIELDS = { parkReason: undefined, parkedAt: undefined } as Partial<OverlordSession>;

/** Persist the marker. Every write drops the legacy `acknowledged` flag and
 *  the retired park fields — the migration is one-way. */
export function saveReview(sessionId: string, next: ReviewState): void {
  sessionStore.patchBySessionId(sessionId, {
    review: next.review,
    reviewMessageKey: next.reviewMessageKey,
    acknowledged: undefined,
    ...RETIRED_FIELDS,
  });
}

/** The single migration point: new field wins, legacy `acknowledged: true` reads
 *  as 'read'. A legacy on-disk `review: 'parked'` reads as no marker. */
export function readReview(rec?: OverlordSession | null): ReviewState {
  if (!rec) return {};
  if (rec.review === 'read') return { review: 'read', ...(rec.reviewMessageKey ? { reviewMessageKey: rec.reviewMessageKey } : {}) };
  if (rec.review) return {};
  return rec.acknowledged === true ? { review: 'read' } : {};
}

export function loadReview(sessionId: string): ReviewState {
  return readReview(sessionStore.getBySessionId(sessionId));
}

// ── Legacy stub ──────────────────────────────────────────────────────────────

/** @deprecated Request summaries are replaced by Task.title. No-op kept for compat. */
export function saveRequestSummary(_sessionId: string, _summary: string): void {
  // no-op
}
