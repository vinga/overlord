import express, { type Express } from 'express';
import type { SessionView } from '../types.js';
import { actionMessage, isSurfaceId, recordAnswer, removeView, replaceView, validateViewInput, type ViewAction } from '../session/views.js';

export interface ViewRouteDeps {
  /** The session's views by { ptyId | overlordId | sessionId }, or an HTTP error. */
  resolveSession: (src: Record<string, unknown>) => { ovrId: string; views?: SessionView[] } | { status: number; error: string };
  saveViews: (ovrId: string, views: SessionView[], removed?: boolean) => void;
}

/**
 * Views: keyed panels in the session's right column, replaced as a whole.
 *
 *   PUT    /api/views              { target, surfaceId, component, title?, attention?, data }
 *   GET    /api/views?target
 *   DELETE /api/views/:surfaceId?target
 *   POST   /api/views/action       { target, surfaceId, name: answer|explain, context: { decision, option? } }
 *
 * target = ptyId | overlordId | sessionId. The action route returns the prompt
 * to send (built from the stored view) and records the answer; the client sends
 * the prompt the way it sends any other.
 */
export function registerViewRoutes(app: Express, deps: ViewRouteDeps): void {
  const target = (src: Record<string, unknown>) =>
    deps.resolveSession({ ptyId: src.ptyId, overlordId: src.overlordId, sessionId: src.sessionId });

  app.put('/api/views', express.json({ limit: '256kb' }), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const input = validateViewInput(body);
    if ('error' in input) { res.status(400).json({ error: input.error }); return; }
    const t = target(body);
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    const result = replaceView(t.views, input, 'push');
    if ('error' in result) { res.status(400).json({ error: result.error }); return; }
    deps.saveViews(t.ovrId, result.views);
    res.json({ ok: true, count: result.views.length });
  });

  app.get('/api/views', (req, res) => {
    const t = target(req.query as Record<string, unknown>);
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    res.json({ views: t.views ?? [] });
  });

  app.delete('/api/views/:surfaceId', (req, res) => {
    const t = target(req.query as Record<string, unknown>);
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    const next = removeView(t.views, req.params.surfaceId);
    if (!next) { res.status(404).json({ error: 'view not found' }); return; }
    deps.saveViews(t.ovrId, next, true);
    res.json({ ok: true, count: next.length });
  });

  app.post('/api/views/action', express.json(), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ctx = (body.context && typeof body.context === 'object' ? body.context : {}) as Record<string, unknown>;
    const decision = typeof ctx.decision === 'string' ? ctx.decision : '';
    const option = typeof ctx.option === 'string' ? ctx.option : '';
    if (!isSurfaceId(body.surfaceId)) { res.status(400).json({ error: 'surfaceId required' }); return; }
    if (body.name !== 'answer' && body.name !== 'explain') { res.status(400).json({ error: 'name must be answer or explain' }); return; }
    const t = target(body);
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    const view = t.views?.find(v => v.surfaceId === body.surfaceId);
    if (!view) { res.status(404).json({ error: 'view not found' }); return; }
    const action: ViewAction = body.name === 'answer' ? { name: 'answer', decision, option } : { name: 'explain', decision };
    const msg = actionMessage(view, action);
    if ('error' in msg) { res.status(400).json({ error: msg.error }); return; }
    if (action.name === 'answer') deps.saveViews(t.ovrId, recordAnswer(t.views ?? [], view.surfaceId, decision, option));
    res.json({
      ok: true,
      action: { name: action.name, surfaceId: view.surfaceId, sourceComponentId: 'root', context: action.name === 'answer' ? { decision, option } : { decision }, userMessage: msg.userMessage },
    });
  });
}
