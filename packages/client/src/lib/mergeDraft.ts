import { saveDraft } from '../hooks/draftStore';

const PREFIX = 'overlord.merge-draft.';
const pending = new Map<string, string>();
export const MERGE_DRAFT_EVENT = 'overlord:merge-draft';

/** Separate from the ordinary draft so a mounted composer's cache cannot hide it. */
export function queueMergeDraft(id: string, prompt: string): void {
  const next = [readPending(id), prompt].filter(Boolean).join('\n\n');
  pending.set(id, next);
  try { localStorage.setItem(PREFIX + id, next); } catch { /* in-memory fallback */ }
  window.dispatchEvent(new CustomEvent(MERGE_DRAFT_EVENT, { detail: { sessionId: id } }));
}

function readPending(id: string): string {
  if (pending.has(id)) return pending.get(id)!;
  try { return localStorage.getItem(PREFIX + id) ?? ''; } catch { return ''; }
}

export function takeMergeDraft(id: string | undefined, draft: string): string {
  if (!id) return draft;
  const extra = readPending(id);
  if (!extra) return draft;
  const next = [draft, extra].filter(Boolean).join('\n\n');
  saveDraft(id, next);
  pending.delete(id);
  try { localStorage.removeItem(PREFIX + id); } catch { /* ignore */ }
  return next;
}
