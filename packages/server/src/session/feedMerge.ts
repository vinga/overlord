import type { Subagent, ActivityItem } from '../types.js';
import { prRefKey } from '../git/prRef.js';

/** Muted `say` lines kept per session (in memory). */
export const MUTED_SPEECH_MAX = 50;

export function sideItemsFromRecord(list: { content: string; timestamp: string }[] | undefined): ActivityItem[] | undefined {
  return list?.length ? list.map(s => ({ kind: 'summary' as const, content: s.content, timestamp: s.timestamp })) : undefined;
}

export function overlayFeed(feed: ActivityItem[] | undefined, ...overlays: (ActivityItem[] | undefined)[]): ActivityItem[] | undefined {
  let out = feed;
  for (const o of overlays) if (o?.length) out = mergeByTime(out ?? [], o);
  return out;
}

/** Timestamp of the newest message the user sent. A compaction summary is a
 *  user item too, but carries an older time than the messages before it, so it
 *  is skipped. Scans from the end and stops at the first match: runs for every
 *  session on every snapshot. */
export function newestUserMessageTs(feed: readonly ActivityItem[]): string | undefined {
  for (let i = feed.length - 1; i >= 0; i--) {
    const item = feed[i];
    if (item.role === 'user' && item.timestamp && !item.isCompactSummary) return item.timestamp;
  }
  return undefined;
}

/** `extra` items (oldest first, each with a timestamp) inserted into an
 *  oldest-first feed before the first item that is newer. Feed order is kept
 *  as-is, including items without a timestamp. */
export function mergeByTime<T extends { timestamp?: string }>(feed: readonly T[], extra: readonly T[]): T[] {
  const out = [...feed];
  let from = 0;
  for (const x of extra) {
    const tx = x.timestamp ? Date.parse(x.timestamp) : NaN;
    let i = out.length;
    if (Number.isFinite(tx)) {
      for (let j = from; j < out.length; j++) {
        const ts = out[j].timestamp;
        if (ts && Date.parse(ts) > tx) { i = j; break; }
      }
    }
    out.splice(i, 0, x);
    from = i + 1;
  }
  return out;
}

/** Tail length for activityFeed in WS snapshots. DetailPanel lazy-loads older
 *  items via REST (`/api/sessions/:id/activity-before`) when the user scrolls
 *  past this boundary.
 *
 *  History: 200 → 30 (first snapshot was 2.4MB at N=26) → 100 max when the tail
 *  was stretched back to the last user message → **10 / 24 now**. At N=83 live
 *  sessions the 30/100 pair produced a 1.4MB snapshot that cost 900–3000ms to
 *  build and 2000–5000ms to serialize, re-sent at up to 5Hz — the server spent
 *  most of its time re-serializing a payload whose bytes were often identical.
 *  The feed is per-session, so this multiplies by session count; it is the one
 *  snapshot field that grows without bound. 10 covers the visible tail. */
export const SNAPSHOT_FEED_TAIL = 10;
/** Hard ceiling when the tail is stretched back to the last user message.
 *  A long tool run can put hundreds of items between the prompt and now;
 *  past this the panel falls back to the "load older" button. Kept above TAIL so
 *  the pinned-prompt header still finds its message in the common case. */
export const SNAPSHOT_FEED_MAX = 24;

/** Tail the feed, but never cut off the user's own last message: during a long
 *  agent run the 30-item tail is all tool calls, so the panel would show work
 *  with no visible prompt behind it. Stretching back to that message costs
 *  nothing for the many sessions whose last prompt is already in the tail. */
export function trimActivityFeed<T extends { kind?: string; role?: string }>(feed: T[] | undefined): T[] | undefined {
  if (!feed || feed.length <= SNAPSHOT_FEED_TAIL) return feed;
  let start = feed.length - SNAPSHOT_FEED_TAIL;
  const floor = Math.max(0, feed.length - SNAPSHOT_FEED_MAX);
  for (let i = start - 1; i >= floor; i--) {
    const item = feed[i];
    if (item.kind === 'message' && item.role === 'user') {
      start = i;
      break;
    }
  }
  return start === 0 ? feed : feed.slice(start);
}

export function trimSubagentFeeds(subs: Subagent[] | undefined): Subagent[] | undefined {
  if (!subs || subs.length === 0) return subs;
  let changed = false;
  const out: Subagent[] = [];
  for (const s of subs) {
    const trimmed = trimActivityFeed(s.activityFeed);
    if (trimmed !== s.activityFeed) {
      changed = true;
      out.push({ ...s, activityFeed: trimmed });
    } else {
      out.push(s);
    }
  }
  return changed ? out : subs;
}

export const JIRA_KEYS_MAX = 5;
export const JIRA_DISMISSED_MAX = 50;
/** Union-merge ordered key lists (pinned first, then existing, then new),
 *  de-duplicated, capped, and with any user-dismissed keys filtered out.
 *  Pinned keys are user-added and exempt from the dismissed filter — pinning a
 *  key IS the un-dismiss — and are placed first so the scanner can never evict
 *  them by filling the cap. */
export function mergeJiraKeys(
  existing: string[] | undefined,
  fresh: string[] | undefined,
  dismissed?: string[],
  pinned?: string[],
): string[] | undefined {
  if (!existing?.length && !fresh?.length && !pinned?.length) return undefined;
  const blocked = dismissed && dismissed.length > 0 ? new Set(dismissed) : null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of pinned ?? []) {
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(k);
    if (out.length >= JIRA_KEYS_MAX) return out;
  }
  for (const k of existing ?? []) {
    if (seen.has(k) || (blocked && blocked.has(k))) continue;
    seen.add(k);
    out.push(k);
    if (out.length >= JIRA_KEYS_MAX) return out;
  }
  for (const k of fresh ?? []) {
    if (seen.has(k) || (blocked && blocked.has(k))) continue;
    seen.add(k);
    out.push(k);
    if (out.length >= JIRA_KEYS_MAX) break;
  }
  return out.length > 0 ? out : undefined;
}

export const PR_REFS_MAX = 10;
export const PR_DISMISSED_MAX = 50;
/** Union-merge for `owner/repo#number` refs. Same rules as mergeJiraKeys —
 *  pinned first and exempt from the dismissed filter — but deduplication is
 *  case-insensitive, since GitHub owner/repo names are, while the casing as
 *  written is what gets stored and shown. Refs the session authored follow the
 *  pins, so mentions never crowd them out of the cap. */
export function mergePrRefs(
  existing: string[] | undefined,
  fresh: string[] | undefined,
  dismissed?: string[],
  pinned?: string[],
  authored?: string[],
): string[] | undefined {
  if (!existing?.length && !fresh?.length && !pinned?.length && !authored?.length) return undefined;
  const blocked = dismissed && dismissed.length > 0
    ? new Set(dismissed.map(prRefKey))
    : null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of pinned ?? []) {
    const key = prRefKey(r);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
    if (out.length >= PR_REFS_MAX) return out;
  }
  for (const r of [...(authored ?? []), ...(existing ?? [])]) {
    const key = prRefKey(r);
    if (seen.has(key) || (blocked && blocked.has(key))) continue;
    seen.add(key);
    out.push(r);
    if (out.length >= PR_REFS_MAX) return out;
  }
  for (const r of fresh ?? []) {
    const key = prRefKey(r);
    if (seen.has(key) || (blocked && blocked.has(key))) continue;
    seen.add(key);
    out.push(r);
    if (out.length >= PR_REFS_MAX) break;
  }
  return out.length > 0 ? out : undefined;
}

export const SKILLS_USED_MAX = 12;
/** Union-merge for skill/command names — same shape as mergeJiraKeys, no dismissed list. */
export function mergeSkillsUsed(
  existing: string[] | undefined,
  fresh: string[] | undefined,
): string[] | undefined {
  if (!existing?.length && !fresh?.length) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of [...(existing ?? []), ...(fresh ?? [])]) {
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(k);
    if (out.length >= SKILLS_USED_MAX) break;
  }
  return out.length > 0 ? out : undefined;
}

/** Shallow array equality — avoids JSON.stringify which allocates large temp strings on every 3s poll. */
export const WORK_REFS_MAX = 10;
/** Union for a session's own work — authored PR refs (`prRefKey`) and pushed
 *  branches (`branchRefKey`). Chronological, newest last; when the cap bites the
 *  oldest go. Dismissed refs are filtered out. */
export function mergeWorkRefs(
  existing: string[] | undefined,
  fresh: string[] | undefined,
  keyOf: (ref: string) => string,
  dismissed?: string[],
): string[] | undefined {
  const blocked = dismissed?.length ? new Set(dismissed.map(keyOf)) : null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of [...(existing ?? []), ...(fresh ?? [])]) {
    const key = keyOf(r);
    if (seen.has(key) || blocked?.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out.length > 0 ? out.slice(-WORK_REFS_MAX) : undefined;
}
