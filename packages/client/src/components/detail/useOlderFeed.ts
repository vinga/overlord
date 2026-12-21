import { useEffect, useRef, useState } from 'react';
import type { ActivityItem, Session } from '../../types';
import { useConversationTrimMark } from '../../lib/conversationTrim';

type Page = { items?: ActivityItem[]; hasMore?: boolean };

/**
 * Conversation history older than the snapshot's feed tail, paged in from
 * `/api/sessions/:id/activity-before`. Closed sessions get their first page at
 * once (the snapshot drops their feed). `setExtraFeed` / `setHasMore` stay
 * exposed: jumps to a message (search, Q&A) page in their own window.
 */
export function useOlderFeed(session: Session | null | undefined) {
  const [hasMore, setHasMore] = useState(false);
  const [extraFeed, setExtraFeed] = useState<ActivityItem[]>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // True once a page said there is nothing older — feedTruncated must not
  // bring the "· · ·" button back then.
  const reachedFeedStartRef = useRef(false);

  // "Clear older than…" cut turns out of the transcript: reset like a session switch.
  const { epoch: trimEpoch } = useConversationTrimMark(session?.sessionId);

  // Reset when the session changes. Not on feedTruncated: it flips true the
  // moment a live feed outgrows the snapshot tail, and that used to wipe the
  // older messages the user had just loaded.
  useEffect(() => {
    setExtraFeed([]);
    reachedFeedStartRef.current = false;
    setHasMore(session?.feedTruncated ?? false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.sessionId, trimEpoch]);
  useEffect(() => {
    if (session?.feedTruncated && !reachedFeedStartRef.current) setHasMore(true);
  }, [session?.feedTruncated]);

  // Closed sessions: server drops activityFeed from the snapshot
  // (stateManager.composeSession), so fetch history once from disk.
  useEffect(() => {
    if (!session || session.state !== 'closed') return;
    if ((session.activityFeed?.length ?? 0) > 0) return;
    const controller = new AbortController();
    fetch(`/api/sessions/${session.sessionId}/activity-before?timestamp=${encodeURIComponent(new Date().toISOString())}&limit=100`, {
      signal: controller.signal,
    })
      .then(r => r.json())
      .then((data: Page) => {
        setExtraFeed(data.items ?? []);
        setHasMore(data.hasMore ?? false);
        reachedFeedStartRef.current = !data.hasMore;
      })
      .catch(() => { /* ignore aborts and errors */ });
    return () => controller.abort();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.sessionId, session?.state, trimEpoch]);

  // A closed session's page reaches up to its last message. Once the session
  // runs again the snapshot carries that tail itself: keep only what is older,
  // or the tail shows twice. Also covers a page that lands after the resume.
  const tailStart = session && session.state !== 'closed' ? session.activityFeed?.[0]?.timestamp : undefined;
  useEffect(() => {
    if (!tailStart) return;
    const overlaps = (it: ActivityItem) => it.timestamp !== undefined && it.timestamp >= tailStart;
    if (extraFeed.some(overlaps)) setExtraFeed(prev => prev.filter(it => !overlaps(it)));
  }, [tailStart, extraFeed]);

  /** The "· · ·" button: one more page before `oldest`. */
  const loadOlder = (oldest: string | undefined) => {
    if (!session || !oldest || loadingOlder) return;
    setLoadingOlder(true);
    fetch(`/api/sessions/${session.sessionId}/activity-before?timestamp=${encodeURIComponent(oldest)}&limit=100`)
      .then(r => r.json())
      .then((data: Page) => {
        if (data.items && data.items.length > 0) setExtraFeed(prev => [...data.items!, ...prev]);
        setHasMore(data.hasMore ?? false);
        reachedFeedStartRef.current = !data.hasMore;
      })
      .catch(() => { /* ignore */ })
      .finally(() => setLoadingOlder(false));
  };

  return { extraFeed, setExtraFeed, hasMore, setHasMore, loadingOlder, loadOlder, reachedFeedStartRef };
}
