import type { RoomAnswer, RoomAnswerHead, SessionView } from '../types.js';
import { MAX_VIEWS, MAX_VIEW_BYTES } from './views.js';

/** Answers pinned from a conversation. In a session one is a Markdown view
 *  (`answer-<timestamp digits>`); in a room it lives in the room config, and
 *  the snapshot carries only its head (the text is read on open). */
export const MAX_ROOM_ANSWERS = 20;
export const MAX_SESSION_ANSWERS = 5;

const ANSWER_ID_RE = /^answer-\d{14,30}$/;
export const isAnswerId = (v: unknown): v is string => typeof v === 'string' && ANSWER_ID_RE.test(v);

/** Read from disk: bad entries are dropped, one per id, never throws. */
export function sanitizeAnswers(raw: unknown): RoomAnswer[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: RoomAnswer[] = [];
  for (const r of raw as Array<Partial<RoomAnswer> | null>) {
    if (!r || typeof r !== 'object' || !isAnswerId(r.surfaceId) || out.some(a => a.surfaceId === r.surfaceId)) continue;
    if (typeof r.markdown !== 'string' || !r.markdown.trim() || Buffer.byteLength(r.markdown) > MAX_VIEW_BYTES) continue;
    out.push({
      surfaceId: r.surfaceId,
      title: typeof r.title === 'string' && r.title ? r.title.slice(0, 60) : 'Pinned answer',
      markdown: r.markdown,
      updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0,
      ...(typeof r.fromOverlordId === 'string' ? { fromOverlordId: r.fromOverlordId } : {}),
      ...(typeof r.fromName === 'string' ? { fromName: r.fromName.slice(0, 120) } : {}),
    });
    if (out.length >= MAX_ROOM_ANSWERS) break;
  }
  return out.length ? out : undefined;
}

// The snapshot asks on every tick; the config hands out the same array until it changes.
const headCache = new WeakMap<RoomAnswer[], RoomAnswerHead[]>();
export function answerHeads(answers: RoomAnswer[]): RoomAnswerHead[] {
  let heads = headCache.get(answers);
  if (!heads) {
    heads = answers.map(({ markdown: _text, ...head }) => head);
    headCache.set(answers, heads);
  }
  return heads;
}

export interface AnswerSource { ovrId: string; name?: string }

/** Add the answer to the room, or replace the one with this id in its place. */
export function putRoomAnswer(
  list: RoomAnswer[] | undefined,
  input: { surfaceId: string; title: string; markdown: string; updatedAt?: number },
  from: AnswerSource,
): { answers: RoomAnswer[] } | { error: string } {
  const answers = list ?? [];
  const answer: RoomAnswer = {
    surfaceId: input.surfaceId, title: input.title, markdown: input.markdown, updatedAt: input.updatedAt ?? Date.now(),
    fromOverlordId: from.ovrId, ...(from.name ? { fromName: from.name.slice(0, 120) } : {}),
  };
  if (answers.some(a => a.surfaceId === answer.surfaceId)) {
    return { answers: answers.map(a => (a.surfaceId === answer.surfaceId ? answer : a)) };
  }
  if (answers.length >= MAX_ROOM_ANSWERS) return { error: `at most ${MAX_ROOM_ANSWERS} pinned answers per room; remove one first` };
  return { answers: [...answers, answer] };
}

/** The room's answer as a view of a session. */
export function putSessionAnswer(list: SessionView[] | undefined, answer: RoomAnswer): { views: SessionView[] } | { error: string } {
  const views = list ?? [];
  if (views.some(v => v.surfaceId === answer.surfaceId)) return { views };
  if (views.filter(v => isAnswerId(v.surfaceId)).length >= MAX_SESSION_ANSWERS) {
    return { error: `at most ${MAX_SESSION_ANSWERS} pinned answers per session; remove one first` };
  }
  if (views.length >= MAX_VIEWS) return { error: `at most ${MAX_VIEWS} views per session; remove one first` };
  return {
    views: [...views, {
      surfaceId: answer.surfaceId, component: 'Markdown', title: answer.title,
      data: { markdown: answer.markdown }, updatedAt: answer.updatedAt, source: 'push',
    }],
  };
}
