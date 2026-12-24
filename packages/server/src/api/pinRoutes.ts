import express, { type Express } from 'express';
import type { Pin } from '../types.js';
import {
  defaultPinLevel, findSamePin, groupOfPin, isTodoOwner, movePin, removePin, setPinDone, setPinOwner,
  setPinText, upsertPin, validatePinInput, type PinLevel, type TodoOwner,
} from '../session/pins.js';

export type PinTarget = { kind: 'session'; ovrId: string; pins?: Pin[] } | { kind: 'room'; cwd: string; pins?: Pin[] };
type Fail = { status: number; error: string };

export interface PinRouteDeps {
  /** `{cwd}` = room; `{overlordId | ptyId | sessionId}` = session, `room: true` = that session's room. */
  resolve: (src: Record<string, unknown>) => PinTarget | Fail;
  /** False when the write did not reach the disk. */
  save: (t: PinTarget, pins: Pin[]) => boolean;
}

/** The level the caller named, if any: `level`, or the older `room` flag. */
function namedLevel(src: Record<string, unknown>): PinLevel | undefined | Fail {
  if (src.level !== undefined && src.level !== null) {
    return src.level === 'room' || src.level === 'session' ? src.level : { status: 400, error: 'level must be room or session' };
  }
  if (src.room === true || src.room === 'true' || src.room === '1') return 'room';
  if (src.room === false || src.room === 'false' || src.room === '0') return 'session';
  return undefined;
}

const idsOf = (src: Record<string, unknown>) => ({ overlordId: src.overlordId, ptyId: src.ptyId, sessionId: src.sessionId });
const describe = (t: PinTarget) => (t.kind === 'room' ? { room: t.cwd } : { overlordId: t.ovrId });
const hasCwd = (src: Record<string, unknown>) => typeof src.cwd === 'string' && !!src.cwd;

/** Links, notes and TODOs pinned to a session or a room. */
export function registerPinRoutes(app: Express, { resolve, save }: PinRouteDeps): void {
  const both = (src: Record<string, unknown>): { session: PinTarget; room: PinTarget } | Fail => {
    const session = resolve(idsOf(src));
    if ('error' in session) return session;
    const room = resolve({ ...idsOf(src), room: true });
    return 'error' in room ? room : { session, room };
  };

  /** Where pin `id` lives. Without a named level both the session and its room are searched. */
  const locate = (src: Record<string, unknown>, id: string): PinTarget | Fail => {
    if (hasCwd(src)) return resolve(src);
    const level = namedLevel(src);
    if (typeof level === 'object') return level;
    const b = both(src);
    if ('error' in b) return b;
    if (level) return b[level];
    const has = (t: PinTarget) => !!t.pins?.some(p => p.id === id);
    return !has(b.session) && has(b.room) ? b.room : b.session;
  };

  // `level=all` adds the session's room pins as `roomPins`.
  app.get('/api/pins', (req, res) => {
    const src = req.query as Record<string, unknown>;
    if (src.level === 'all' && !hasCwd(src)) {
      const b = both(src);
      if ('error' in b) { res.status(b.status).json({ error: b.error }); return; }
      res.json({ target: { ...describe(b.session), ...describe(b.room) }, pins: b.session.pins ?? [], roomPins: b.room.pins ?? [] });
      return;
    }
    const level = namedLevel(src);
    if (typeof level === 'object') { res.status(level.status).json({ error: level.error }); return; }
    const t = resolve(hasCwd(src) ? src : { ...idsOf(src), room: level === 'room' });
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    res.json({ target: describe(t), pins: t.pins ?? [] });
  });

  // No level named: an equal pin is updated where it already is (so an agent
  // re-pinning a link does not undo the user's move), a new one goes to its
  // kind's default level.
  app.post('/api/pins', express.json(), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const level = namedLevel(body);
    if (typeof level === 'object') { res.status(level.status).json({ error: level.error }); return; }
    const input = validatePinInput({ url: body.url, title: body.title, kind: body.kind, text: body.text, owner: body.owner });
    let t: PinTarget | Fail;
    let source: { target: PinTarget; pins: Pin[] } | undefined;
    if (hasCwd(body)) {
      t = resolve(body);
      if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
      if ('error' in input) { res.status(400).json({ error: input.error }); return; }
    } else {
      const b = both(body);
      if ('error' in b) { res.status(b.status).json({ error: b.error }); return; }
      if ('error' in input) { res.status(400).json({ error: input.error }); return; }
      const inSession = findSamePin(b.session.pins, input);
      const chosen = level ?? (inSession ? 'session' : findSamePin(b.room.pins, input) ? 'room' : defaultPinLevel(input.kind));
      t = b[chosen];
      // Named "room" while the session holds the same pin: raise it, no copy left behind.
      if (chosen === 'room' && inSession) {
        const moved = movePin(b.session.pins, b.room.pins, inSession.id);
        if ('error' in moved) { res.status(moved.status).json({ error: moved.error }); return; }
        source = { target: b.session, pins: moved.source };
        t = { ...t, pins: moved.target };
      }
    }
    const result = upsertPin(t.pins, input);
    if ('error' in result) {
      const where = t.kind === 'room' ? 'this room' : 'this session';
      res.status(400).json({ error: `${where} is full: ${result.error}` });
      return;
    }
    if (!save(t, result.pins)) { res.status(500).json({ error: 'could not save the pin' }); return; }
    if (source) save(source.target, source.pins);
    res.json({ target: describe(t), level: t.kind, pin: result.pin });
  });

  // Move a pin between a session and the room it is shown in:
  // { to: 'room' | 'session', overlordId | ptyId | sessionId }.
  app.post('/api/pins/:pinId/move', express.json(), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.to !== 'room' && body.to !== 'session') { res.status(400).json({ error: 'to must be room or session' }); return; }
    const b = both(body);
    if ('error' in b) { res.status(b.status).json({ error: b.error }); return; }
    const target = b[body.to];
    const source = body.to === 'room' ? b.session : b.room;
    const already = target.pins?.find(p => p.id === req.params.pinId);
    if (already) { res.json({ target: describe(target), level: target.kind, pin: already }); return; }
    const moved = movePin(source.pins, target.pins, req.params.pinId);
    if ('error' in moved) { res.status(moved.status).json({ error: moved.error }); return; }
    // Target first: a failure leaves the pin where it was, never nowhere.
    if (!save(target, moved.target)) { res.status(500).json({ error: 'could not save the pin' }); return; }
    save(source, moved.source);
    res.json({ target: describe(target), level: target.kind, pin: moved.pin });
  });

  // Check off / reassign a TODO pin: PATCH /api/pins/:pinId { done?, by?, owner? },
  // or edit a text pin: { text } (same target query/body as POST).
  app.patch('/api/pins/:pinId', express.json(), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const t = locate({ ...(req.query as Record<string, unknown>), ...body }, req.params.pinId);
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    if (body.text !== undefined) {
      const edited = setPinText(t.pins, req.params.pinId, body.text);
      if (!edited) { res.status(404).json({ error: 'text pin not found' }); return; }
      if ('error' in edited) { res.status(400).json({ error: edited.error }); return; }
      save(t, edited.pins);
      res.json({ pin: edited.pin });
      return;
    }
    const hasDone = body.done !== undefined;
    const hasOwner = body.owner !== undefined;
    if (!hasDone && !hasOwner) { res.status(400).json({ error: 'done or owner required' }); return; }
    if (hasDone && typeof body.done !== 'boolean') { res.status(400).json({ error: 'done must be a boolean' }); return; }
    if (hasOwner && !isTodoOwner(body.owner)) { res.status(400).json({ error: 'owner must be user or agent' }); return; }
    const stepGroup = groupOfPin(t.pins, req.params.pinId);
    if (stepGroup !== undefined) { res.status(409).json({ error: `managed by group ${stepGroup} — its script ticks it, not the TODO list` }); return; }
    let result: { pins: Pin[]; pin: Pin } | undefined = { pins: t.pins ?? [], pin: undefined as unknown as Pin };
    if (hasOwner) result = setPinOwner(result.pins, req.params.pinId, body.owner as TodoOwner);
    if (result && hasDone) result = setPinDone(result.pins, req.params.pinId, body.done as boolean, body.by === 'agent' ? 'agent' : 'user');
    if (!result) { res.status(404).json({ error: 'todo not found' }); return; }
    save(t, result.pins);
    res.json({ pin: result.pin });
  });

  app.delete('/api/pins/:pinId', (req, res) => {
    const t = locate(req.query as Record<string, unknown>, req.params.pinId);
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    const stepGroup = groupOfPin(t.pins, req.params.pinId);
    if (stepGroup !== undefined) { res.status(409).json({ error: `managed by group ${stepGroup} — remove the whole group instead` }); return; }
    const next = removePin(t.pins, req.params.pinId);
    if (!next) { res.status(404).json({ error: 'pin not found' }); return; }
    save(t, next);
    res.json({ ok: true });
  });
}
