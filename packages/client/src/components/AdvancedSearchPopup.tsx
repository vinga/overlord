import React, { useState, useEffect, useRef, useMemo } from 'react';
import type { OfficeSnapshot, Session, Room, ArchiveEntry, ActivityItem } from '../types';
import { searchFeed, BoldExcerpt, matchKind, occurrences, searchAge, type SearchMatch, type MatchKind } from '../lib/search';
import { useJiraMeta } from '../hooks/useJiraMeta';
import styles from './AdvancedSearchPopup.module.css';

interface AdvancedSearchPopupProps {
  snapshot: OfficeSnapshot | null;
  customNames: Record<string, string>;
  onSelectSession: (session: Session, timestamp?: string, query?: string) => void;
  onOpenArchive: (entry: ArchiveEntry, timestamp?: string, query?: string) => void;
  onClose: () => void;
  /** Pre-filled query, e.g. handed over from the inline office search. */
  initialQuery?: string;
}

interface ArchiveHit {
  item: ActivityItem;
  excerpt: string;
  boldRanges: [number, number][];
}

interface ArchiveSearchResponse {
  entries: Array<{ entry: ArchiveEntry; matches: ArchiveHit[] }>;
  truncated: boolean;
}

const INCLUDE_ARCHIVED_KEY = 'overlord:searchIncludeArchived';
const FILTER_KEY = 'overlord:searchFilter';

type Filter = 'all' | MatchKind;
const FILTERS: Array<{ id: Filter; label: string; title: string }> = [
  { id: 'all', label: 'All', title: 'Every kind of match' },
  { id: 'title', label: 'Titles', title: 'Sessions whose name matches' },
  { id: 'ticket', label: 'Tickets', title: 'Jira tickets of a session' },
  { id: 'you', label: 'You', title: 'What you wrote' },
  { id: 'agent', label: 'Agent', title: "The agent's messages" },
  { id: 'tool', label: 'Tools', title: 'Tool calls and their results' },
  { id: 'thinking', label: 'Thinking', title: "The agent's thinking" },
];
const ROLE_LABEL: Record<Exclude<MatchKind, 'title'>, string> = { ticket: 'ticket', you: 'you', agent: 'agent', tool: 'tool', thinking: 'thinking' };
/** Matches `.panel` width in AdvancedSearchPopup.module.css. */
const SEARCH_PANEL_WIDTH = 440;

interface SessionResult {
  key: string;
  session: Session;
  displayName: string;
  parentName?: string;
  isSubagent: boolean;
  state: string;
  matches: SearchMatch[];
  /** Where the query sits in the session's name. */
  titleRanges: [number, number][];
}

interface RoomResult {
  room: Room;
  sessionResults: SessionResult[];
  totalMatches: number;
  titleHits: number;
}

const STATE_COLOR: Record<string, string> = {
  working: '#a78bfa',
  thinking: '#a78bfa',
  waiting: '#f59e0b',
  idle: '#374151',
};

function getDisplayName(session: Session, customNames: Record<string, string>): string {
  return customNames[session.sessionId] ?? session.proposedName ?? session.sessionId.slice(0, 8);
}

/** The matches a filter leaves. `title` shows the session alone. */
function shownMatches<M extends { item: ActivityItem }>(matches: M[], filter: Filter): M[] {
  if (filter === 'all') return matches;
  if (filter === 'title') return [];
  return matches.filter(m => matchKind(m.item) === filter);
}

/** One session (live or archived) with its matching fragments. */
function ResultGroup({ name, nameRanges, lead, sub, matches, expanded, onExpand, onOpen }: {
  name: string;
  nameRanges: [number, number][];
  lead: React.ReactNode;
  sub?: string;
  matches: Array<{ item: ActivityItem; excerpt: string; boldRanges: [number, number][] }>;
  expanded: boolean;
  onExpand: () => void;
  onOpen: (timestamp?: string) => void;
}) {
  const visible = expanded ? matches : matches.slice(0, 3);
  const more = matches.length - visible.length;
  const key = (fn: () => void) => (e: React.KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); } };
  return (
    <div className={styles.sessionGroup} data-result={name}>
      <div className={styles.sessionHeader} onClick={() => onOpen()} role="button" tabIndex={0} onKeyDown={key(() => onOpen())}>
        {lead}
        <span className={styles.sessionName}><BoldExcerpt text={name} ranges={nameRanges} /></span>
        {sub && <span className={styles.sessionParent}>{sub}</span>}
        {nameRanges.length > 0 && <span className={styles.titleTag} data-title-hit>title</span>}
        {matches.length > 0 && <span className={styles.sessionBadge}>{matches.length}</span>}
      </div>
      {visible.map((match, i) => {
        const kind = matchKind(match.item);
        return (
          <div key={i} className={styles.fragment} onClick={() => onOpen(match.item.timestamp)} role="button" tabIndex={0} onKeyDown={key(() => onOpen(match.item.timestamp))}>
            <span className={`${styles.fragmentRole} ${styles[`fragmentRole_${kind}`] ?? ''}`}>
              {kind === 'tool' ? (match.item.toolName ?? 'tool') : ROLE_LABEL[kind]}
            </span>
            <span className={styles.fragmentText}><BoldExcerpt text={match.excerpt} ranges={match.boldRanges} /></span>
            {match.item.timestamp && <span className={styles.fragmentTime}>{searchAge(match.item.timestamp)}</span>}
          </div>
        );
      })}
      {more > 0 && (
        <button className={styles.showMore} onClick={onExpand}>{more} more match{more === 1 ? '' : 'es'}</button>
      )}
    </div>
  );
}

export function AdvancedSearchPopup({
  snapshot,
  customNames,
  onSelectSession,
  onOpenArchive,
  onClose,
  initialQuery = '',
}: AdvancedSearchPopupProps) {
  const [query, setQuery] = useState(initialQuery);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [includeArchived, setIncludeArchived] = useState<boolean>(() => {
    try { return localStorage.getItem(INCLUDE_ARCHIVED_KEY) === '1'; } catch { return false; }
  });
  const [archiveResults, setArchiveResults] = useState<ArchiveSearchResponse | null>(null);
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [filter, setFilter] = useState<Filter>(() => {
    try { const f = localStorage.getItem(FILTER_KEY); return FILTERS.some(x => x.id === f) ? (f as Filter) : 'all'; } catch { return 'all'; }
  });
  const inputRef = useRef<HTMLInputElement>(null);
  const jiraMeta = useJiraMeta();

  useEffect(() => {
    try { localStorage.setItem(INCLUDE_ARCHIVED_KEY, includeArchived ? '1' : '0'); } catch { /* ignore */ }
  }, [includeArchived]);
  useEffect(() => {
    try { localStorage.setItem(FILTER_KEY, filter); } catch { /* ignore */ }
  }, [filter]);

  useEffect(() => {
    setTimeout(() => inputRef.current?.focus(), 20);
  }, []);

  // The bottom-docked session panel is position:fixed elsewhere; it reads this
  // to sit right of the search column instead of covering it.
  useEffect(() => {
    const root = document.documentElement.style;
    root.setProperty('--search-panel-width', `${SEARCH_PANEL_WIDTH}px`);
    return () => { root.removeProperty('--search-panel-width'); };
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Live-session feeds are no longer in the snapshot (they are sent only for the
  // focused session), so cross-session search runs server-side. Keyed by
  // `sessionId` or `sessionId::agentId`, matching the result keys built below.
  const [liveHits, setLiveHits] = useState<Map<string, ActivityItem[]>>(new Map());
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) { setLiveHits(new Map()); return; }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`, { signal: controller.signal });
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as {
          sessions: Array<{ sessionId: string; subagentId?: string; items: ActivityItem[] }>;
        };
        const next = new Map<string, ActivityItem[]>();
        for (const row of body.sessions) {
          next.set(row.subagentId ? `${row.sessionId}::${row.subagentId}` : row.sessionId, row.items);
        }
        setLiveHits(next);
      } catch (err) {
        if ((err as { name?: string }).name !== 'AbortError') setLiveHits(new Map());
      }
    }, 250);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [query]);

  useEffect(() => {
    const q = query.trim();
    if (!includeArchived || q.length < 2) {
      setArchiveResults(null);
      setArchiveLoading(false);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setArchiveLoading(true);
      try {
        const res = await fetch(`/api/archive/search?q=${encodeURIComponent(q)}`, { signal: controller.signal });
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as ArchiveSearchResponse;
        setArchiveResults(body);
      } catch (err) {
        if ((err as { name?: string }).name !== 'AbortError') {
          setArchiveResults({ entries: [], truncated: false });
        }
      } finally {
        setArchiveLoading(false);
      }
    }, 250);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [query, includeArchived]);

  const results = useMemo<RoomResult[]>(() => {
    const q = query.trim();
    if (!q || !snapshot) return [];

    const out: RoomResult[] = [];
    for (const room of snapshot.rooms) {
      const sessionResults: SessionResult[] = [];
      for (const session of room.sessions) {
        const jiraItems: ActivityItem[] = (session.jiraKeys ?? []).map(k => {
          const title = jiraMeta[k]?.title;
          return {
            kind: 'tool',
            toolName: 'JIRA',
            content: title ? `${k} — ${title}` : k,
          };
        });
        // jiraKeys still ride the snapshot, so they stay searchable client-side;
        // feed items come from /api/search.
        const matches = searchFeed([...jiraItems, ...(liveHits.get(session.sessionId) ?? [])], q);
        const displayName = getDisplayName(session, customNames);
        const titleRanges = occurrences(displayName, q);
        if (matches.length > 0 || titleRanges.length > 0) {
          sessionResults.push({
            key: session.sessionId,
            session,
            displayName,
            isSubagent: false,
            state: session.state,
            matches,
            titleRanges,
          });
        }
        for (const sub of session.subagents ?? []) {
          const subMatches = searchFeed(liveHits.get(`${session.sessionId}::${sub.agentId}`) ?? [], q);
          if (subMatches.length > 0) {
            sessionResults.push({
              key: `${session.sessionId}::${sub.agentId}`,
              session,
              displayName: [sub.agentType, sub.description].filter(Boolean).join(' · ').slice(0, 45),
              parentName: getDisplayName(session, customNames),
              isSubagent: true,
              state: sub.state,
              matches: subMatches,
              titleRanges: [],
            });
          }
        }
      }
      if (sessionResults.length > 0) {
        // A name that matches is the strongest hit: those sessions lead their room.
        sessionResults.sort((a, b) => Number(b.titleRanges.length > 0) - Number(a.titleRanges.length > 0));
        const titleHits = sessionResults.filter(s => s.titleRanges.length > 0).length;
        const totalMatches = sessionResults.reduce((acc, s) => acc + s.matches.length, 0) + titleHits;
        out.push({ room, sessionResults, totalMatches, titleHits });
      }
    }
    return out.sort((a, b) => b.titleHits - a.titleHits || b.totalMatches - a.totalMatches);
  }, [query, snapshot, customNames, jiraMeta, liveHits]);

  const qTrimmed = query.trim();

  const archived = useMemo(() => (includeArchived ? archiveResults?.entries ?? [] : []).map(e => ({
    ...e, titleRanges: occurrences(e.entry.name || '', qTrimmed),
  })), [includeArchived, archiveResults, qTrimmed]);

  // How many hits of each kind, over everything found: the numbers on the chips.
  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: 0, title: 0, ticket: 0, you: 0, agent: 0, tool: 0, thinking: 0 };
    const add = (titleHit: boolean, matches: Array<{ item: ActivityItem }>) => {
      if (titleHit) { c.title++; c.all++; }
      for (const m of matches) { c[matchKind(m.item)]++; c.all++; }
    };
    for (const r of results) for (const s of r.sessionResults) add(s.titleRanges.length > 0, s.matches);
    for (const a of archived) add(a.titleRanges.length > 0, a.matches);
    return c;
  }, [results, archived]);

  const view = useMemo(() => results.map(r => {
    const sessions = r.sessionResults
      .map(s => ({ ...s, shown: shownMatches(s.matches, filter) }))
      .filter(s => (filter === 'all' ? true : filter === 'title' ? s.titleRanges.length > 0 : s.shown.length > 0));
    return { room: r.room, sessions, total: sessions.reduce((n, s) => n + s.shown.length + (filter === 'all' || filter === 'title' ? Number(s.titleRanges.length > 0) : 0), 0) };
  }).filter(r => r.sessions.length > 0), [results, filter]);

  const archivedView = useMemo(() => archived
    .map(a => ({ ...a, shown: shownMatches(a.matches, filter) }))
    .filter(a => (filter === 'all' ? true : filter === 'title' ? a.titleRanges.length > 0 : a.shown.length > 0)), [archived, filter]);
  const archivedTotal = archivedView.reduce((n, a) => n + a.shown.length + (filter === 'all' || filter === 'title' ? Number(a.titleRanges.length > 0) : 0), 0);
  const expand = (key: string) => setExpanded(prev => new Set([...prev, key]));

  return (
    <div className={styles.panel} role="dialog" aria-label="Advanced search">
      <div className={styles.header}>
        <h2 className={styles.title}>Advanced Search</h2>
        <button className={styles.closeBtn} onClick={onClose} title="Close (Esc)">✕</button>
      </div>

      <div className={styles.inputWrap}>
        <svg className={styles.inputIcon} viewBox="0 0 16 16" fill="none">
          <circle cx="6.5" cy="6.5" r="4.5" stroke="currentColor" strokeWidth="1.5" />
          <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
        <input
          ref={inputRef}
          type="text"
          className={styles.input}
          placeholder="Search across all rooms…"
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
        {query && (
          <button
            className={styles.inputClear}
            onClick={() => { setQuery(''); inputRef.current?.focus(); }}
            title="Clear"
          >✕</button>
        )}
      </div>

      <div className={styles.chips} role="toolbar" aria-label="Filter results">
        {FILTERS.map(f => (
          <button
            key={f.id}
            type="button"
            className={`${styles.chip} ${filter === f.id ? styles.chip_on : ''}`}
            aria-pressed={filter === f.id}
            disabled={f.id !== 'all' && f.id !== filter && qTrimmed.length > 0 && counts[f.id] === 0}
            onClick={() => setFilter(f.id)}
            title={f.title}
            data-filter={f.id}
          >
            {f.label}{qTrimmed && counts[f.id] > 0 && <span className={styles.chipCount}>{counts[f.id]}</span>}
          </button>
        ))}
        <button
          type="button"
          className={`${styles.chip} ${styles.chipArchive} ${includeArchived ? styles.chip_on : ''}`}
          aria-pressed={includeArchived}
          onClick={() => setIncludeArchived(v => !v)}
          title="Also search archived sessions"
          data-filter="archived"
        >
          {includeArchived ? '☑' : '☐'} Archived
        </button>
      </div>

      <div className={styles.results}>
        {!qTrimmed && (
          <div className={styles.empty}>Type to search across all rooms, sessions and subagents.</div>
        )}
        {qTrimmed && view.length === 0 && archivedView.length === 0 && !archiveLoading && (
          <div className={styles.empty}>
            No results for &laquo;{qTrimmed}&raquo;{filter !== 'all' && counts.all > 0 ? ` in ${FILTERS.find(f => f.id === filter)!.label}` : ''}
            {!includeArchived && <> — archived sessions are not searched</>}
          </div>
        )}
        {view.map(r => (
          <div key={r.room.id} className={styles.roomGroup}>
            <div className={styles.roomHeader}>
              <span>{r.room.name}</span>
              <span className={styles.roomCount}>· {r.total} match{r.total === 1 ? '' : 'es'}</span>
            </div>
            {r.sessions.map(sr => (
              <ResultGroup
                key={sr.key}
                name={sr.displayName}
                nameRanges={sr.titleRanges}
                lead={<span className={styles.sessionDot} style={{ color: STATE_COLOR[sr.state] ?? '#6b7280' }}>●</span>}
                sub={sr.isSubagent && sr.parentName ? `← ${sr.parentName}` : undefined}
                matches={sr.shown}
                expanded={expanded.has(sr.key)}
                onExpand={() => expand(sr.key)}
                onOpen={ts => onSelectSession(sr.session, ts, qTrimmed)}
              />
            ))}
          </div>
        ))}

        {includeArchived && qTrimmed.length >= 2 && (
          <div className={styles.roomGroup}>
            <div className={`${styles.roomHeader} ${styles.roomHeader_archive}`}>
              <span>Archive</span>
              {archiveLoading && <span className={styles.archiveStatus}>searching…</span>}
              {!archiveLoading && archiveResults && (
                <span className={styles.roomCount}>
                  · {archivedTotal} match{archivedTotal === 1 ? '' : 'es'}
                  {archiveResults.truncated ? ' · showing first 300' : ''}
                </span>
              )}
            </div>
            {!archiveLoading && archiveResults && archivedView.length === 0 && (
              <div className={styles.empty}>No archived hits.</div>
            )}
            {archivedView.map(({ entry, shown, titleRanges }) => {
              const key = `archive::${entry.sessionId}`;
              return (
                <ResultGroup
                  key={key}
                  name={entry.name || entry.sessionId.slice(0, 8)}
                  nameRanges={entry.name ? titleRanges : []}
                  lead={<span className={styles.archiveBadge}>ARCH</span>}
                  sub={searchAge(entry.archivedAt)}
                  matches={shown}
                  expanded={expanded.has(key)}
                  onExpand={() => expand(key)}
                  onOpen={ts => { onOpenArchive(entry, ts, qTrimmed); onClose(); }}
                />
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
