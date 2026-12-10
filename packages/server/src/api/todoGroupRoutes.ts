import express, { type Express } from 'express';
import type { Pin } from '../types.js';
import { replaceTodoGroup, validateTodoGroupInput } from '../session/pins.js';

export interface TodoGroupDeps {
  /** The session's pins by { ptyId | overlordId | sessionId }, or an HTTP error. */
  resolveSession: (src: Record<string, unknown>) => { ovrId: string; pins?: Pin[] } | { status: number; error: string };
  savePins: (ovrId: string, pins: Pin[]) => void;
}

/**
 * Step groups: a script (e.g. a skill's checklist) pushes its whole step list
 * and it shows as a read-only, collapsible group in the session's TODO list.
 *
 *   PUT /api/todos/group { ptyId | overlordId | sessionId, group, title?, items: [{ id, title, status, note? }] }
 *
 * Full replace, so a lost call heals on the next one; `items: []` removes the group.
 */
export function registerTodoGroupRoutes(app: Express, deps: TodoGroupDeps): void {
  app.put('/api/todos/group', express.json({ limit: '256kb' }), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const input = validateTodoGroupInput(body);
    if ('error' in input) { res.status(400).json({ error: input.error }); return; }
    const t = deps.resolveSession({ ptyId: body.ptyId, overlordId: body.overlordId, sessionId: body.sessionId });
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    const result = replaceTodoGroup(t.pins, input);
    if ('error' in result) { res.status(400).json({ error: result.error }); return; }
    deps.savePins(t.ovrId, result.pins);
    res.json({ ok: true, count: input.items.length });
  });
}
