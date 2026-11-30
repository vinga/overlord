import { globalSettingsStore } from './globalSettingsStore.js';
import type { JiraIssueMeta } from '../types.js';

const HIT_TTL_MS = 60 * 60 * 1000;   // 1h for successful fetches
const MISS_TTL_MS = 5 * 60 * 1000;   // 5m for 401/403 and the first network error
const GONE_TTL_MS = 24 * 60 * 60 * 1000;  // 24h for 404: the ticket does not exist
const MAX_BACKOFF_MS = 60 * 60 * 1000;    // network errors back off 5m → 10m → … → 1h
const HOT_TTL_MS = 5 * 60 * 1000;    // 5m for in-flight tickets on live sessions

/** Statuses that still move while someone is working — worth polling often. */
const LIVE_STATUSES = new Set(['todo', 'inprogress', 'inreview']);

function isLiveStatus(status?: string): boolean {
  if (!status) return false;
  return LIVE_STATUSES.has(status.toLowerCase().replace(/[^a-z]/g, ''));
}
const FETCH_CONCURRENCY = 3;
const FETCH_TIMEOUT_MS = 5000;
const SLOT_DEADLINE_MS = FETCH_TIMEOUT_MS * 2;

interface Entry {
  meta: JiraIssueMeta | null;
  fetchedAt: number;
  /** Overrides the TTL picked from `meta` (404s, backoff after errors). */
  ttl?: number;
  /** Failed fetches in a row; a success resets it. */
  failures?: number;
}

const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<void>>();
let activeFetches = 0;
const queue: string[] = [];
let warnedAuth = false;

export function credsReady(): { baseUrl: string; email: string; token: string } | null {
  const s = globalSettingsStore.get();
  const baseUrl = s.jiraBaseUrl?.replace(/\/+$/, '');
  if (!baseUrl || !s.jiraEmail || !s.jiraApiToken) return null;
  return { baseUrl, email: s.jiraEmail, token: s.jiraApiToken };
}

function isFresh(entry: Entry, hot: boolean): boolean {
  if (entry.ttl !== undefined) return Date.now() - entry.fetchedAt < entry.ttl;
  let ttl = HIT_TTL_MS;
  if (entry.meta === null) ttl = MISS_TTL_MS;
  else if (hot && isLiveStatus(entry.meta.status)) ttl = HOT_TTL_MS;
  return Date.now() - entry.fetchedAt < ttl;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** A fetch that failed (network, timeout, 5xx): keep the last good meta — a
 *  blip must not wipe a ticket's title — and back off. Logged once per streak,
 *  not on every retry. */
function markFailed(key: string, reason: string): void {
  const prev = cache.get(key);
  const failures = (prev?.failures ?? 0) + 1;
  if (failures === 1) console.warn(`[jiraTitleCache] fetch error for ${key}: ${reason} — retrying with backoff`);
  cache.set(key, {
    meta: prev?.meta ?? null,
    fetchedAt: Date.now(),
    ttl: Math.min(MISS_TTL_MS * 2 ** (failures - 1), MAX_BACKOFF_MS),
    failures,
  });
}

async function fetchOne(key: string): Promise<void> {
  const creds = credsReady();
  if (!creds) {
    cache.set(key, { meta: null, fetchedAt: Date.now() });
    return;
  }
  const url = `${creds.baseUrl}/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,issuetype,status`;
  const auth = Buffer.from(`${creds.email}:${creds.token}`).toString('base64');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: {
        Authorization: `Basic ${auth}`,
        Accept: 'application/json',
      },
      signal: ctl.signal,
    });
    if (res.status === 401 || res.status === 403) {
      if (!warnedAuth) {
        console.warn(`[jiraTitleCache] auth failed (${res.status}) for key ${key} — check jiraEmail / jiraApiToken`);
        warnedAuth = true;
      }
      cache.set(key, { meta: null, fetchedAt: Date.now() });
      return;
    }
    if (res.status === 404) {
      // No such ticket (or not visible): ask again tomorrow, not every 5 min.
      if (cache.get(key)?.ttl !== GONE_TTL_MS) console.warn(`[jiraTitleCache] ${key} not found (404) — next check in 24h`);
      cache.set(key, { meta: null, fetchedAt: Date.now(), ttl: GONE_TTL_MS });
      return;
    }
    if (!res.ok) {
      markFailed(key, `HTTP ${res.status}`);
      return;
    }
    const json = (await res.json()) as {
      fields?: {
        summary?: unknown;
        issuetype?: { name?: unknown };
        status?: { name?: unknown; statusCategory?: { key?: unknown } };
      };
    };
    const f = json.fields;
    const meta: JiraIssueMeta = {
      title: str(f?.summary),
      type: str(f?.issuetype?.name),
      status: str(f?.status?.name),
      statusCategory: str(f?.status?.statusCategory?.key),
    };
    // Treat a row with no usable field as a miss (shorter TTL, keeps retrying).
    const usable = meta.title || meta.type || meta.status;
    cache.set(key, { meta: usable ? meta : null, fetchedAt: Date.now() });
  } catch (err) {
    const e = err as { name?: string; message?: string };
    markFailed(key, `${e?.name ?? 'Error'} ${e?.message ?? ''}`.trim());
  } finally {
    clearTimeout(timer);
  }
}

/** Debug stats for the in-process Jira title cache. */
export function getJiraCacheStats(): {
  cacheSize: number;
  cacheHits: number;
  cacheMisses: number;
  queueLength: number;
  inflightSize: number;
  activeFetches: number;
  credsReady: boolean;
  sample: { key: string; hasMeta: boolean; ageMs: number }[];
} {
  let hits = 0;
  let misses = 0;
  const now = Date.now();
  const sample: { key: string; hasMeta: boolean; ageMs: number }[] = [];
  for (const [k, v] of cache) {
    if (v.meta) hits++; else misses++;
    if (sample.length < 10) sample.push({ key: k, hasMeta: !!v.meta, ageMs: now - v.fetchedAt });
  }
  return {
    cacheSize: cache.size,
    cacheHits: hits,
    cacheMisses: misses,
    queueLength: queue.length,
    inflightSize: inflight.size,
    activeFetches,
    credsReady: !!credsReady(),
    sample,
  };
}

function drainQueue(): void {
  while (activeFetches < FETCH_CONCURRENCY && queue.length > 0) {
    const key = queue.shift()!;
    if (inflight.has(key)) continue;
    activeFetches++;
    // The abort timer alone is not enough: an undici fetch can stay pending
    // after abort(), and three such hangs wedge the queue for good. The race
    // frees the slot whatever the fetch does.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const hardStop = new Promise<void>((resolve) => {
      deadline = setTimeout(() => {
        console.warn(`[jiraTitleCache] fetch for ${key} still pending after ${SLOT_DEADLINE_MS}ms — freeing its slot`);
        markFailed(key, `still pending after ${SLOT_DEADLINE_MS}ms`);
        resolve();
      }, SLOT_DEADLINE_MS);
    });
    const p = Promise.race([fetchOne(key), hardStop]).finally(() => {
      clearTimeout(deadline);
      activeFetches--;
      inflight.delete(key);
      drainQueue();
    });
    inflight.set(key, p);
  }
}

/** Return the cached metadata for `key`, or null if not yet fetched / fetch
 *  failed. When the entry is missing or stale, schedule a background fetch — the
 *  next caller (typically the next snapshot tick) will see the fresh value.
 *
 *  `hot` = the key belongs to at least one non-closed session. Combined with a
 *  still-moving status (To Do / In Progress / In Review) it drops the TTL to 5m
 *  so the lozenge tracks the board; everything else stays on the 1h TTL. */
export function getCachedJiraMeta(key: string, hot = false): JiraIssueMeta | null {
  const entry = cache.get(key);
  if (!entry || !isFresh(entry, hot)) {
    if (credsReady() && !inflight.has(key) && !queue.includes(key)) {
      queue.push(key);
      drainQueue();
    }
    return entry?.meta ?? null;
  }
  return entry.meta;
}

/** Title-only convenience for server-side text search (live + archive). */
export function getCachedJiraTitle(key: string): string | null {
  return getCachedJiraMeta(key)?.title ?? null;
}

/** Drop the cached entries for `keys` so the next `getCachedJiraMeta` treats
 *  them as a miss and queues a refetch. Used by the Detail panel's manual
 *  refresh — the TTLs (1h / 5m hot) are too coarse for "check now".
 *  In-flight fetches are left alone: they are already fresh work. */
export function invalidateJiraKeys(keys: string[]): void {
  for (const key of keys) cache.delete(key);
}

/** Drop the in-process cache. Called when settings change so a fresh token
 *  takes effect immediately without a server restart. */
export function clearJiraTitleCache(): void {
  cache.clear();
  warnedAuth = false;
  for (const fn of clearListeners) fn();
}

const clearListeners = new Set<() => void>();
/** Other Jira caches (the hover-card detail cache) drop with this one. */
export function onJiraCacheClear(fn: () => void): void {
  clearListeners.add(fn);
}

/** Store meta fetched elsewhere (the detail endpoint) so the chip lozenge
 *  matches what the hover card just showed. */
export function primeJiraMeta(key: string, meta: JiraIssueMeta): void {
  if (meta.title || meta.type || meta.status) cache.set(key, { meta, fetchedAt: Date.now() });
}
