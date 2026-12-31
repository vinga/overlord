import express, { type Express } from 'express';
import type { RoomAnswer, SessionView } from '../types.js';
import { isAnswerId, putRoomAnswer, putSessionAnswer } from '../session/roomAnswers.js';
import { actionMessage, isSurfaceId, keepClosedView, recordAnswer, removeView, replaceView, restoreView, validateViewInput, type ViewAction } from '../session/views.js';

export interface ViewRouteDeps {
  /** The session's views by { ptyId | overlordId | sessionId }, or an HTTP error. */
  resolveSession: (src: Record<string, unknown>) => { ovrId: string; views?: SessionView[]; closedViews?: SessionView[] } | { status: number; error: string };
  /** `closed`: the new list of closed views, when it changed. False = not saved. */
  saveViews: (ovrId: string, views: SessionView[], removed?: boolean, closed?: SessionView[]) => boolean | void;
  /** A marker block's text from the session's messages (restore of a message view). */
  findMessageBlock?: (ovrId: string, surfaceId: string) => { title?: string; markdown: string } | undefined;
  /** The room by { cwd }, or the one the named session is shown in. */
  resolveRoom?: (src: Record<string, unknown>) => { cwd: string; answers?: RoomAnswer[] } | { status: number; error: string };
  /** False when the write did not reach the disk. */
  saveRoomAnswers?: (cwd: string, answers: RoomAnswer[]) => boolean;
  sessionName?: (ovrId: string) => string | undefined;
}

/**
 * Views: keyed panels in the session's right column, replaced as a whole.
 *
 *   PUT    /api/views              { target, surfaceId, component, title?, attention?, refresh?, data }
 *   GET    /api/views?target
 *   DELETE /api/views/:surfaceId?target
 *   POST   /api/views/restore      { target, surfaceId, fromMessage? }  (a closed view back; fromMessage: else the newest marker block's text)
 *   POST   /api/views/action       { target, surfaceId, name: answer|explain|refresh, context: { decision, option? | options? } }
 *
 * Answers pinned from the conversation (`answer-<digits>`) may live in the room instead:
 *   PUT    /api/views              { target, level: 'room', … }
 *   GET    /api/views/:id/text?cwd | target      a room answer's text
 *   DELETE /api/views/:id?level=room&(cwd | target)
 *   POST   /api/views/:id/move     { target, to: room | session, cwd? }  (cwd: the room it leaves)
 *
 * target = ptyId | overlordId | sessionId. The action route returns the prompt
 * to send (built from the stored view) and records the answer; the client sends
 * the prompt the way it sends any other.
 */
export function registerViewRoutes(app: Express, deps: ViewRouteDeps): void {
  const target = (src: Record<string, unknown>) =>
    deps.resolveSession({ ptyId: src.ptyId, overlordId: src.overlordId, sessionId: src.sessionId });

  const roomOf = (src: Record<string, unknown>) =>
    deps.resolveRoom?.({ cwd: src.cwd, ptyId: src.ptyId, overlordId: src.overlordId, sessionId: src.sessionId }) ?? { status: 404, error: 'room not found' };

  app.put('/api/views', express.json({ limit: '256kb' }), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const input = validateViewInput(body);
    if ('error' in input) { res.status(400).json({ error: input.error }); return; }
    const t = target(body);
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    if (body.level === 'room') {
      if (!isAnswerId(input.surfaceId) || !('markdown' in input.data)) { res.status(400).json({ error: 'only pinned answers can live in a room' }); return; }
      const room = roomOf(body);
      if ('error' in room) { res.status(room.status).json({ error: room.error }); return; }
      const put = putRoomAnswer(room.answers, { surfaceId: input.surfaceId, title: input.title, markdown: input.data.markdown }, { ovrId: t.ovrId, name: deps.sessionName?.(t.ovrId) });
      if ('error' in put) { res.status(400).json({ error: put.error }); return; }
      if (!deps.saveRoomAnswers?.(room.cwd, put.answers)) { res.status(500).json({ error: 'could not save the answer' }); return; }
      res.json({ ok: true, level: 'room', count: put.answers.length });
      return;
    }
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

  app.get('/api/views/:surfaceId/text', (req, res) => {
    const room = roomOf(req.query as Record<string, unknown>);
    if ('error' in room) { res.status(room.status).json({ error: room.error }); return; }
    const answer = room.answers?.find(a => a.surfaceId === req.params.surfaceId);
    if (!answer) { res.status(404).json({ error: 'answer not found' }); return; }
    res.json({ markdown: answer.markdown });
  });

  app.post('/api/views/:surfaceId/move', express.json(), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const id = req.params.surfaceId;
    if (!isAnswerId(id)) { res.status(400).json({ error: 'only pinned answers can be moved' }); return; }
    if (body.to !== 'room' && body.to !== 'session') { res.status(400).json({ error: 'to must be room or session' }); return; }
    const t = target(body);
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    const room = roomOf(body);
    if ('error' in room) { res.status(room.status).json({ error: room.error }); return; }
    const view = t.views?.find(v => v.surfaceId === id);
    const answer = room.answers?.find(a => a.surfaceId === id);
    if (body.to === 'room' ? !view : !answer) {
      if (body.to === 'room' ? answer : view) { res.json({ ok: true, level: body.to }); return; } // already there
      res.status(404).json({ error: 'answer not found' });
      return;
    }
    // Target first: a failure leaves the answer where it was, never nowhere.
    if (body.to === 'room') {
      const markdown = 'markdown' in view!.data ? view!.data.markdown : '';
      const put = putRoomAnswer(room.answers, { surfaceId: id, title: view!.title, markdown, updatedAt: view!.updatedAt }, { ovrId: t.ovrId, name: deps.sessionName?.(t.ovrId) });
      if ('error' in put) { res.status(400).json({ error: put.error }); return; }
      if (!deps.saveRoomAnswers?.(room.cwd, put.answers)) { res.status(500).json({ error: 'could not save the answer' }); return; }
      deps.saveViews(t.ovrId, removeView(t.views, id) ?? []);
    } else {
      const put = putSessionAnswer(t.views, answer!);
      if ('error' in put) { res.status(400).json({ error: put.error }); return; }
      if (deps.saveViews(t.ovrId, put.views) === false) { res.status(500).json({ error: 'could not save the answer' }); return; }
      deps.saveRoomAnswers?.(room.cwd, room.answers!.filter(a => a.surfaceId !== id));
    }
    res.json({ ok: true, level: body.to });
  });

  app.delete('/api/views/:surfaceId', (req, res) => {
    if (req.query.level === 'room') {
      const room = roomOf(req.query as Record<string, unknown>);
      if ('error' in room) { res.status(room.status).json({ error: room.error }); return; }
      const left = (room.answers ?? []).filter(a => a.surfaceId !== req.params.surfaceId);
      if (left.length === (room.answers ?? []).length) { res.status(404).json({ error: 'answer not found' }); return; }
      if (!deps.saveRoomAnswers?.(room.cwd, left)) { res.status(500).json({ error: 'could not save the change' }); return; }
      res.json({ ok: true, count: left.length });
      return;
    }
    const t = target(req.query as Record<string, unknown>);
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    const gone = t.views?.find(v => v.surfaceId === req.params.surfaceId);
    const next = removeView(t.views, req.params.surfaceId);
    if (!next || !gone) { res.status(404).json({ error: 'view not found' }); return; }
    deps.saveViews(t.ovrId, next, true, keepClosedView(t.closedViews, gone));
    res.json({ ok: true, count: next.length });
  });

  app.post('/api/views/restore', express.json({ limit: '256kb' }), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!isSurfaceId(body.surfaceId)) { res.status(400).json({ error: 'surfaceId required' }); return; }
    const t = target(body);
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    const block = body.fromMessage === true ? deps.findMessageBlock?.(t.ovrId, body.surfaceId) : undefined;
    const r = restoreView(t.views, t.closedViews, body.surfaceId, block);
    if ('error' in r) { res.status(r.status).json({ error: r.error }); return; }
    if (r.state === 'restored') deps.saveViews(t.ovrId, r.views, false, r.closed);
    res.json({ ok: true, state: r.state });
  });

  app.post('/api/views/action', express.json(), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ctx = (body.context && typeof body.context === 'object' ? body.context : {}) as Record<string, unknown>;
    const decision = typeof ctx.decision === 'string' ? ctx.decision : '';
    // One answer (`option`) or several of a multiple-choice item (`options`).
    const options = Array.isArray(ctx.options) ? ctx.options.filter((o): o is string => typeof o === 'string')
      : typeof ctx.option === 'string' && ctx.option ? [ctx.option] : [];
    if (!isSurfaceId(body.surfaceId)) { res.status(400).json({ error: 'surfaceId required' }); return; }
    if (body.name !== 'answer' && body.name !== 'explain' && body.name !== 'refresh') { res.status(400).json({ error: 'name must be answer, explain or refresh' }); return; }
    const t = target(body);
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    const view = t.views?.find(v => v.surfaceId === body.surfaceId);
    if (!view) { res.status(404).json({ error: 'view not found' }); return; }
    const action: ViewAction = body.name === 'answer' ? { name: 'answer', decision, options }
      : body.name === 'explain' ? { name: 'explain', decision } : { name: 'refresh' };
    const msg = actionMessage(view, action);
    if ('error' in msg) { res.status(400).json({ error: msg.error }); return; }
    if (msg.answer !== undefined) deps.saveViews(t.ovrId, recordAnswer(t.views ?? [], view.surfaceId, decision, msg.answer));
    const context = action.name === 'answer' ? { decision, options: msg.answer?.split(',') ?? [] } : action.name === 'explain' ? { decision } : {};
    res.json({
      ok: true,
      action: { name: action.name, surfaceId: view.surfaceId, sourceComponentId: 'root', context, userMessage: msg.userMessage },
    });
  });
}
