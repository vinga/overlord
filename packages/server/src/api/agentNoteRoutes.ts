import express, { type Express } from 'express';

export type NoteTarget = { kind: 'room'; cwd: string } | { kind: 'session'; ovrId: string };

export interface AgentNoteRouteDeps {
  /** The caller's session, or (room: true) the room it is shown in. */
  resolve: (src: Record<string, unknown>) => NoteTarget | { status: number; error: string };
  read: (t: NoteTarget) => string;
  /** Keep a copy of the text about to change; its path. Throws when it cannot. */
  backup: (t: NoteTarget, notes: string) => string;
  /** False when the notes could not be stored. */
  write: (t: NoteTarget, notes: string) => boolean;
}

/** Below the 100 KB JSON body limit of the routes the notes editors save through. */
export const NOTES_MAX_BYTES = 90 * 1024;

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;

/** Add `text` at the end: a list item continues a list, anything else is a new paragraph. */
export function appendNote(existing: string, text: string): string {
  const base = existing.replace(/\s+$/, '');
  const addition = text.trim();
  if (!base) return addition;
  const lastLine = base.slice(base.lastIndexOf('\n') + 1);
  return `${base}${LIST_ITEM.test(lastLine) && LIST_ITEM.test(addition) ? '\n' : '\n\n'}${addition}`;
}

/** From this length on, one edit may remove at most half of the notes. */
export const LARGE_NOTE_CHARS = 400;

/** Exact, unique find-and-replace, like an agent's code edit. */
export function editNote(existing: string, oldText: string, newText: string): { notes: string } | { status: number; error: string } {
  const at = oldText ? existing.indexOf(oldText) : -1;
  if (at === -1) return { status: 409, error: 'old text not found in the notes; run "note show" and copy it exactly' };
  if (existing.indexOf(oldText, at + 1) !== -1) return { status: 409, error: 'old text occurs more than once; include more of the text around it' };
  const notes = existing.slice(0, at) + newText + existing.slice(at + oldText.length);
  if (!notes.trim()) return { status: 409, error: 'this would empty the notes; only the user can do that, in Overlord' };
  // What the edit really removes: old minus the start and end it shares with new.
  const max = Math.min(oldText.length, newText.length);
  let head = 0;
  while (head < max && oldText[head] === newText[head]) head++;
  let tail = 0;
  while (tail < max - head && oldText[oldText.length - 1 - tail] === newText[newText.length - 1 - tail]) tail++;
  if (existing.length >= LARGE_NOTE_CHARS && oldText.length - head - tail > existing.length / 2) {
    return { status: 409, error: 'this would replace more than half of the notes in one edit; edit smaller parts' };
  }
  return { notes };
}

/**
 * Notes for agents (bin/ovr note): the same text the Notes view edits.
 *
 *   GET  /api/note?target&level
 *   POST /api/note  { target, level?, mode: append, text }
 *   POST /api/note  { target, level?, mode: edit, old, new }
 *
 * target = ptyId | overlordId | sessionId; level = room (default) | session.
 * Both run here on the current text, not in the CLI, so two sessions of a room
 * cannot overwrite each other. There is no whole-text replace on purpose: an
 * agent must not be able to lose the user's notes. Each write keeps a copy.
 */
export function registerAgentNoteRoutes(app: Express, deps: AgentNoteRouteDeps): void {
  const target = (src: Record<string, unknown>): NoteTarget | { status: number; error: string } => {
    const level = src.level ?? 'room';
    if (level !== 'room' && level !== 'session') return { status: 400, error: 'level must be room or session' };
    return deps.resolve({ ptyId: src.ptyId, overlordId: src.overlordId, sessionId: src.sessionId, room: level === 'room' });
  };

  app.get('/api/note', (req, res) => {
    const t = target(req.query as Record<string, unknown>);
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    res.json({ target: t, notes: deps.read(t) });
  });

  app.post('/api/note', express.json({ limit: '256kb' }), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { mode, text, old: oldText, new: newText } = body;
    if (mode !== 'append' && mode !== 'edit') { res.status(400).json({ error: 'mode must be append or edit' }); return; }
    if (mode === 'append' && (typeof text !== 'string' || !text.trim())) { res.status(400).json({ error: 'text required' }); return; }
    if (mode === 'edit' && (typeof oldText !== 'string' || !oldText || typeof newText !== 'string')) { res.status(400).json({ error: 'old and new required' }); return; }
    const t = target(body);
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    const before = deps.read(t);
    const result = mode === 'append' ? { notes: appendNote(before, text as string) } : editNote(before, oldText as string, newText as string);
    if ('error' in result) { res.status(result.status).json({ error: result.error }); return; }
    const { notes } = result;
    if (Buffer.byteLength(notes, 'utf-8') > NOTES_MAX_BYTES) { res.status(413).json({ error: 'notes would exceed 90 KB' }); return; }
    let backup: string | undefined;
    try { if (before.trim()) backup = deps.backup(t, before); } catch { res.status(500).json({ error: 'could not back the notes up; nothing was changed' }); return; }
    if (!deps.write(t, notes)) { res.status(500).json({ error: 'notes could not be saved' }); return; }
    res.json({ ok: true, target: t, backup });
  });
}
