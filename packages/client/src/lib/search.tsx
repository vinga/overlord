import React from 'react';
import type { ActivityItem } from '../types';

export interface SearchMatch {
  item: ActivityItem;
  excerpt: string;
  boldRanges: [number, number][];
}

export function buildCorpus(item: ActivityItem): string {
  if (item.kind === 'thinking' && item.isRedacted) return '';
  const parts: string[] = [item.content];
  if (item.inputJson) parts.push(item.inputJson);
  if (item.resultJson) parts.push(item.resultJson);
  return parts.join(' ');
}

export function makeExcerpt(
  corpus: string,
  query: string,
  windowSize = 120,
): { text: string; start: number; end: number } {
  const lower = corpus.toLowerCase();
  const idx = lower.indexOf(query.toLowerCase());
  if (idx === -1) return { text: corpus.slice(0, windowSize), start: -1, end: -1 };
  const half = Math.floor(windowSize / 2);
  const from = Math.max(0, idx - half + Math.floor(query.length / 2));
  const to = Math.min(corpus.length, from + windowSize);
  const adjusted = Math.max(0, to - windowSize);
  const text = (adjusted > 0 ? '…' : '') + corpus.slice(adjusted, to) + (to < corpus.length ? '…' : '');
  const matchInExcerpt = idx - adjusted + (adjusted > 0 ? 1 : 0);
  return { text, start: matchInExcerpt, end: matchInExcerpt + query.length };
}

export function searchFeed(feed: ActivityItem[], query: string): SearchMatch[] {
  const q = query.toLowerCase();
  return feed
    .filter(item => buildCorpus(item).toLowerCase().includes(q))
    .map(item => {
      const corpus = buildCorpus(item);
      const { text, start, end } = makeExcerpt(corpus, query);
      return { item, excerpt: text, boldRanges: start >= 0 ? [[start, end] as [number, number]] : [] };
    });
}

export function BoldExcerpt({ text, ranges }: { text: string; ranges: [number, number][] }) {
  if (ranges.length === 0) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (const [s, e] of ranges) {
    if (s > cursor) parts.push(text.slice(cursor, s));
    parts.push(<strong key={s}>{text.slice(s, e)}</strong>);
    cursor = e;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}

/** Where a search hit sits. `title` = the session's name, not a feed item. */
export type MatchKind = 'title' | 'ticket' | 'you' | 'agent' | 'tool' | 'thinking';

export function matchKind(item: ActivityItem): Exclude<MatchKind, 'title'> {
  if (item.kind === 'tool') return item.toolName === 'JIRA' ? 'ticket' : 'tool';
  if (item.kind === 'thinking') return 'thinking';
  return item.role === 'user' ? 'you' : 'agent';
}

/** Every case-insensitive occurrence of `query` in `text`, as [start, end) ranges. */
export function occurrences(text: string, query: string): [number, number][] {
  const q = query.toLowerCase();
  if (!q) return [];
  const lower = text.toLowerCase();
  const out: [number, number][] = [];
  for (let at = lower.indexOf(q); at !== -1; at = lower.indexOf(q, at + q.length)) out.push([at, at + q.length]);
  return out;
}

/** "5m ago" … "3d ago", then a date: "2256h ago" tells nobody anything. */
export function searchAge(iso: string, now: number = Date.now()): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';
  const m = Math.floor((now - then) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  const at = new Date(then);
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][at.getMonth()];
  return `${at.getDate()} ${month}${at.getFullYear() === new Date(now).getFullYear() ? '' : ` ${at.getFullYear()}`}`;
}
