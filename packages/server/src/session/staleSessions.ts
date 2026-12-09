const DAY_MS = 24 * 60 * 60 * 1000;

export interface StaleCandidate {
  sessionId: string;
  state: string;
  sessionType?: string;
  ptyAlive?: boolean;
}

export interface StaleSession<T> {
  session: T;
  /** Transcript mtime, epoch ms. */
  lastTouchedAt: number;
}

/**
 * Sessions safe to bulk-archive: closed, no live terminal, not a note, and the
 * transcript untouched for more than `days` days.
 *
 * Freshness is the transcript's mtime (`mtimeOf`), never `lastActivity` — that
 * field is seed-only. A session whose transcript cannot be found has an unknown
 * age and is never selected.
 */
export function selectStaleSessions<T extends StaleCandidate>(
  sessions: T[],
  days: number,
  mtimeOf: (session: T) => number | null,
  now: number = Date.now(),
): StaleSession<T>[] {
  const cutoff = now - days * DAY_MS;
  const out: StaleSession<T>[] = [];
  for (const session of sessions) {
    if (session.state !== 'closed') continue;
    if (session.ptyAlive) continue;
    if (session.sessionType === 'note') continue;
    const mtime = mtimeOf(session);
    if (mtime === null || isNaN(mtime) || mtime >= cutoff) continue;
    out.push({ session, lastTouchedAt: mtime });
  }
  return out;
}
