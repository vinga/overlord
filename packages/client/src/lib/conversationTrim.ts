/** "Clear older than N days" for a Claude conversation — burger-menu action.
 *  Server: api/conversationTrimRoutes.ts. */

import { useEffect, useState } from 'react';

export const TRIM_DAYS = [7, 30] as const;

/** Window event fired after a trim; feed hooks drop what they cached for that session. */
export const CONVERSATION_TRIMMED_EVENT = 'overlord:conversation-trimmed';

export interface TrimMark {
  /** Trims of this session seen by this tab. Put it in an effect's deps to reset a feed cache. */
  epoch: number;
  /** ISO time of the first kept prompt after the last trim; '' = never trimmed here.
   *  Feed items older than it were cut out and must not be shown. */
  floor: string;
}

const NO_TRIM: TrimMark = { epoch: 0, floor: '' };

/** The trims of `sessionId` seen by this tab — the removed turns must not linger
 *  in client-side feed caches. */
export function useConversationTrimMark(sessionId: string | undefined): TrimMark {
  const [mark, setMark] = useState<{ sessionId?: string } & TrimMark>(NO_TRIM);
  useEffect(() => {
    if (!sessionId) return;
    const onTrimmed = (e: Event) => {
      const detail = (e as CustomEvent<{ sessionId?: string; floor?: string }>).detail;
      if (detail?.sessionId !== sessionId) return;
      setMark(prev => ({ sessionId, epoch: (prev.sessionId === sessionId ? prev.epoch : 0) + 1, floor: detail.floor ?? '' }));
    };
    window.addEventListener(CONVERSATION_TRIMMED_EVENT, onTrimmed);
    return () => window.removeEventListener(CONVERSATION_TRIMMED_EVENT, onTrimmed);
  }, [sessionId]);
  return mark.sessionId === sessionId ? mark : NO_TRIM;
}

/** Items at or after the trim floor; the same array when nothing is older. */
export function dropBeforeFloor<T extends { timestamp?: string }>(items: T[], floor: string): T[] {
  if (!floor || !items.some(it => it.timestamp !== undefined && it.timestamp < floor)) return items;
  return items.filter(it => it.timestamp === undefined || it.timestamp >= floor);
}
export type TrimDays = typeof TRIM_DAYS[number];

export interface TrimPreview {
  /** Turns older than the window; 0 = nothing to clear. */
  turnsRemoved: number;
  /** Why nothing can be cleared ('nothing-older' | 'everything-older'). */
  reason?: string;
  /** A /compact summary stays, so the agent may still know older facts. */
  keptHasCompactSummary?: boolean;
}

export type TrimOutcome =
  | { ok: true; wasLive: boolean; sessionId: string; cwd: string; turnsRemoved: number }
  | { ok: false; error: string };

const url = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}/conversation-trim`;

export async function fetchTrimPreview(sessionId: string, days: TrimDays): Promise<TrimPreview | null> {
  try {
    const r = await fetch(`${url(sessionId)}?days=${days}`);
    if (!r.ok) return null;
    const body = await r.json() as Partial<TrimPreview>;
    return typeof body.turnsRemoved === 'number' ? body as TrimPreview : null;
  } catch {
    return null;
  }
}

export async function trimConversation(sessionId: string, days: TrimDays): Promise<TrimOutcome> {
  try {
    const r = await fetch(url(sessionId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ days }),
    });
    const body = await r.json().catch(() => ({})) as { error?: string; wasLive?: boolean; sessionId?: string; cwd?: string; turnsRemoved?: number; firstKeptMs?: number };
    if (!r.ok) return { ok: false, error: body.error ?? `Clear failed (${r.status})` };
    const floor = body.firstKeptMs ? new Date(body.firstKeptMs).toISOString() : '';
    window.dispatchEvent(new CustomEvent(CONVERSATION_TRIMMED_EVENT, { detail: { sessionId, floor } }));
    return { ok: true, wasLive: !!body.wasLive, sessionId: body.sessionId ?? sessionId, cwd: body.cwd ?? '', turnsRemoved: body.turnsRemoved ?? 0 };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** Menu hint and tooltip for one preview. `null` preview = still loading or unavailable. */
export function trimItemText(preview: TrimPreview | null | undefined, days: TrimDays, busy: boolean): { hint: string; title: string; enabled: boolean } {
  if (busy) return { hint: 'busy', title: 'The agent is working — wait until it stops', enabled: false };
  if (preview === undefined) return { hint: '…', title: '', enabled: false };
  if (preview === null) return { hint: '', title: 'Could not read this conversation', enabled: false };
  if (preview.turnsRemoved === 0) {
    return preview.reason === 'everything-older'
      ? { hint: 'all of it', title: `Every message is older than ${days} days — use Clear`, enabled: false }
      : { hint: 'nothing', title: `Nothing here is older than ${days} days`, enabled: false };
  }
  const n = preview.turnsRemoved;
  const base = `Removes ${n} ${n === 1 ? 'turn' : 'turns'} older than ${days} days for good and restarts the agent. A copy of the transcript is kept.`;
  return {
    hint: `${n} ${n === 1 ? 'turn' : 'turns'}`,
    title: preview.keptHasCompactSummary ? `${base} A /compact summary stays, so the agent may still recall older facts.` : base,
    enabled: true,
  };
}
