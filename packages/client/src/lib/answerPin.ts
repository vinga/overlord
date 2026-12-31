import type { Level } from '../components/PinLevel';

/** An answer pinned from the conversation is a card with its own copy of the
 *  text: in the room (default) or, moved there, a Markdown view of the session.
 *  It stays after /clear and does not follow the conversation. */
const PREFIX = 'answer-';

/** `2026-12-31T16:50:24.123Z` → `answer-20261231165024123`. */
export const answerPinId = (timestamp: string): string => PREFIX + timestamp.replace(/\D/g, '');
export const isAnswerPin = (surfaceId: string): boolean => /^answer-\d{14,}$/.test(surfaceId);

/** When the pinned answer was written, or null. */
export function answerPinTime(surfaceId: string): Date | null {
  const m = /^answer-(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/.exec(surfaceId);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h, mi, s));
}

/** First line that says something: no marker comments, tables, fences or rules. */
export function answerTitle(markdown: string): string {
  for (const raw of markdown.split('\n')) {
    const line = raw.trim();
    if (!line || /^(<!--|\||```|~~~|[-*_]{3,}$)/.test(line)) continue;
    const text = line.replace(/^(?:#+|>|[-*+]|\d+[.)])\s+/, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|__|`/g, '').replace(/:$/, '').trim();
    if (text) return text.length > 60 ? `${text.slice(0, 59)}…` : text;
  }
  return 'Pinned answer';
}

/** The server's refusals, in words for the user. */
function reason(error: string | undefined, fallback: string): string {
  const limit = /^at most (\d+) (pinned answers|views) per (room|session)/.exec(error ?? '');
  if (limit) return `This ${limit[3]} is full (${limit[1]} ${limit[2]}): remove one first`;
  if (error?.startsWith('data over')) return 'This answer is too long to pin';
  return error ?? fallback;
}

/** Pin to the room the session is shown in. null = pinned; otherwise why not. */
export async function pinAnswer(overlordId: string, timestamp: string, markdown: string): Promise<string | null> {
  try {
    const res = await fetch('/api/views', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ overlordId, level: 'room', surfaceId: answerPinId(timestamp), component: 'Markdown', title: answerTitle(markdown), data: { markdown } }),
    });
    if (res.ok) return null;
    const { error } = await res.json().catch(() => ({})) as { error?: string };
    return reason(error, 'Not pinned — try again');
  } catch {
    return 'Not pinned — no connection to the server';
  }
}

/** Move a pinned answer between the room `cwd` and a session. null = moved. */
export async function moveAnswer(surfaceId: string, to: Level, overlordId: string | undefined, cwd: string | undefined): Promise<string | null> {
  if (!overlordId) return 'this session has no record yet';
  try {
    const res = await fetch(`/api/views/${encodeURIComponent(surfaceId)}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ overlordId, to, ...(cwd ? { cwd } : {}) }),
    });
    if (res.ok) return null;
    const { error } = await res.json().catch(() => ({})) as { error?: string };
    return reason(error, `Failed (${res.status})`);
  } catch {
    return 'Network error';
  }
}

/** Unpin a room's answer. Resolves to false when it was not removed. */
export async function removeRoomAnswer(surfaceId: string, cwd: string): Promise<boolean> {
  try {
    return (await fetch(`/api/views/${encodeURIComponent(surfaceId)}?level=room&cwd=${encodeURIComponent(cwd)}`, { method: 'DELETE' })).ok;
  } catch { return false; }
}
