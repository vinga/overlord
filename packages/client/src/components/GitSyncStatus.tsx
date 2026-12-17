import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Room } from '../types';
import styles from './GitSyncStatus.module.css';

type Props = Pick<Room, 'gitAhead' | 'gitBehind' | 'gitUpstream' | 'gitDirty' | 'gitFetchedAt'> & {
  /** The room's folder: with it, a button fetches the remote on click. */
  cwd?: string;
};

/** "just now", "5 min ago", "3 h ago", "2 d ago". */
export function fetchedAgo(at: number, now: number): string {
  const min = Math.floor(Math.max(0, now - at) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.floor(min / 60)} h ago`;
  return `${Math.floor(min / 1440)} d ago`;
}

/** An open panel fetches in the background at most this often (server enforces it too). */
const AUTO_FETCH_EVERY_MS = 60 * 60_000;
/** How often an open panel checks whether that hour has passed — no request unless it has. */
const AUTO_CHECK_EVERY_MS = 5 * 60_000;

/** One line on how the room's branch stands against its remote: to commit, to
 *  push, to pull — as of the last fetch, whose age it shows. Nothing fetches on
 *  the server's timer: the ↻ button runs one `git fetch`, and while this line is
 *  on screen it asks for one itself when the last fetch is over an hour old. */
export const GitSyncStatus = React.memo(function GitSyncStatus({ gitAhead = 0, gitBehind = 0, gitUpstream, gitDirty = 0, gitFetchedAt, cwd }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // The age is the point of the label: keep it moving while it is shown.
  useEffect(() => {
    if (gitFetchedAt === undefined) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, [gitFetchedAt]);

  const fetchNow = useCallback(async () => {
    if (!cwd) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/git/fetch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: string } | null;
        setError(body?.error ?? `HTTP ${res.status}`);
      }
    } catch {
      setError('server unreachable');
    } finally {
      setBusy(false);
    }
  }, [cwd]);

  // Background fetch, only while this line is shown and the tab is visible:
  // on open when the last fetch is over an hour old, then hourly. Silent — a
  // failure shows nothing and is not retried for another hour.
  const fetchedAtRef = useRef(gitFetchedAt);
  fetchedAtRef.current = gitFetchedAt;
  const lastAutoRef = useRef(0);
  const hasUpstream = !!gitUpstream;
  useEffect(() => {
    if (!cwd || !hasUpstream) return;
    const maybeFetch = () => {
      if (document.visibilityState !== 'visible') return;
      const t = Date.now();
      const last = Math.max(fetchedAtRef.current ?? 0, lastAutoRef.current);
      if (t - last < AUTO_FETCH_EVERY_MS) return;
      lastAutoRef.current = t;
      void fetch('/api/git/fetch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd, auto: true }),
      }).catch(() => { /* silent */ });
    };
    maybeFetch();
    const timer = setInterval(maybeFetch, AUTO_CHECK_EVERY_MS);
    document.addEventListener('visibilitychange', maybeFetch);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', maybeFetch); };
  }, [cwd, hasUpstream]);

  // Not read yet (server sweep pending) and nothing else known: say nothing.
  if (gitUpstream === undefined && !gitAhead && !gitBehind && !gitDirty) return null;

  const parts: React.ReactNode[] = [];
  if (gitUpstream === null) {
    parts.push(<span key="up" className={styles.warn} title="This branch tracks no remote branch">not on remote</span>);
  }
  if (gitAhead > 0) {
    parts.push(<span key="ahead" className={styles.ahead} title={`${gitAhead} local commit${gitAhead === 1 ? '' : 's'} not pushed`}>↑{gitAhead} to push</span>);
  }
  if (gitBehind > 0) {
    parts.push(<span key="behind" className={styles.behind} title={`${gitBehind} commit${gitBehind === 1 ? '' : 's'} on ${gitUpstream ?? 'the remote'} not pulled (as of the last fetch)`}>↓{gitBehind} to pull</span>);
  }
  if (gitDirty > 0) {
    // First: the thing most often left to do.
    parts.unshift(<span key="dirty" className={styles.dirty} title={`${gitDirty} modified file${gitDirty === 1 ? '' : 's'}: tracked files with uncommitted changes, staged or not (new untracked files not counted)`}>{gitDirty} to commit</span>);
  }
  if (gitUpstream && !gitAhead && !gitBehind && !gitDirty) {
    parts.unshift(<span key="ok" className={styles.ok} title={`Nothing to commit, nothing to push or pull — in sync with ${gitUpstream} (as of the last fetch)`}>✓ all pushed</span>);
  }

  if (gitUpstream) {
    const age = gitFetchedAt === undefined ? 'never fetched' : `fetched ${fetchedAgo(gitFetchedAt, now)}`;
    const exact = gitFetchedAt === undefined ? 'No fetch recorded in this checkout' : `Last fetch: ${new Date(gitFetchedAt).toLocaleString()}`;
    parts.push(
      <span key="fetch" className={styles.fetch}>
        {parts.length > 0 && <span className={styles.sep}>·</span>}
        {error
          ? <span className={styles.warn} title={error} data-fetch-error>fetch failed</span>
          : <span className={styles.age} title={`${exact}. Pull and push counts are as of then.`} data-fetched>{busy ? 'fetching…' : age}</span>}
        {cwd && (
          <button
            type="button"
            className={`${styles.fetchBtn} ${busy ? styles.spin : ''}`}
            onClick={fetchNow}
            disabled={busy}
            title={`Fetch ${gitUpstream.split('/')[0]} now (git fetch)`}
            aria-label="Fetch the remote now"
            data-fetch-btn
          >↻</button>
        )}
      </span>,
    );
  }

  return (
    <div className={styles.line}>
      {/* The fetch part carries its own dot, so the dot wraps with it instead of dangling. */}
      {parts.map((p, i) => <React.Fragment key={i}>{i > 0 && (p as React.ReactElement).key !== 'fetch' && <span className={styles.sep}>·</span>}{p}</React.Fragment>)}
    </div>
  );
});
