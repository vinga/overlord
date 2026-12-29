import express, { type Express } from 'express';

/**
 * Session admin for agents (`bin/ovr session`): find, open, archive, unarchive and
 * delete sessions by overlordId, sessionId or exact name.
 *
 *   GET  /api/sessions/find?q=&archived=1      matches (q empty → every session)
 *   POST /api/sessions/admin/open              { ref }   closed or archived → running
 *   POST /api/sessions/admin/archive           { ref, caller…, self?, force? }
 *   POST /api/sessions/admin/unarchive         { ref }
 *   POST /api/sessions/admin/delete            { ref, caller…, yes?, self?, force? }
 *
 * caller… = ptyId | overlordId | sessionId of the session running `ovr` (for
 * the self guard). Delete without `yes` is a dry run: it resolves and reports,
 * and touches nothing. Whether the agent may pass `yes` is the agent rule's
 * business (user consent in the conversation) — see /api/agent-instructions.
 */

export interface SessionRef {
  kind: 'live' | 'archived';
  sessionId: string;
  overlordId: string;
  name: string;
  state: string;          // live state, or 'archived'
  room: string;           // room name (live) or folder (archived)
}

export type AdminReply = { status: number; body: Record<string, unknown> };

export interface SessionAdminDeps {
  listLive: () => SessionRef[];
  listArchived: () => SessionRef[];
  /** overlordId of the calling session, or undefined when it cannot be told. */
  callerOvrId: (src: Record<string, unknown>) => string | undefined;
  archive: (sessionId: string) => Promise<AdminReply>;
  unarchive: (sessionId: string) => AdminReply;
  /** Start the process of a closed session again, with its conversation. */
  open: (sessionId: string) => Promise<AdminReply>;
  deleteLive: (sessionId: string, reason: string) => void;
  deleteArchived: (sessionId: string, via: string) => AdminReply;
}

/** Exact match on overlordId or sessionId, else on the name (case-insensitive).
 *  Live sessions before archived ones; one entry per overlordId. */
export function resolveSessionRef(q: string, live: readonly SessionRef[], archived: readonly SessionRef[]): SessionRef[] {
  const want = q.trim();
  if (!want) return [];
  const all = [...live, ...archived];
  const byId = all.filter(s => s.overlordId === want || s.sessionId === want);
  const hits = byId.length > 0 ? byId : all.filter(s => s.name.trim().toLowerCase() === want.toLowerCase());
  const seen = new Set<string>();
  return hits.filter(s => (seen.has(s.overlordId) ? false : (seen.add(s.overlordId), true)));
}

const truthy = (v: unknown): boolean => v === true || v === 'true' || v === '1' || v === 1;

export function registerSessionAdminRoutes(app: Express, deps: SessionAdminDeps): void {
  app.get('/api/sessions/find', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const withArchived = truthy(req.query.archived);
    const live = deps.listLive();
    const archived = withArchived ? deps.listArchived() : [];
    res.json({ matches: q.trim() ? resolveSessionRef(q, live, archived) : [...live, ...archived] });
  });

  /** One ref → one session, or the HTTP error to send. */
  const pick = (body: Record<string, unknown>, archivedToo: boolean): SessionRef | AdminReply => {
    let ref = typeof body.ref === 'string' ? body.ref : '';
    // "self": the calling session, named on purpose — the self guard is satisfied.
    if (ref === 'self') {
      const me = deps.callerOvrId(body);
      if (!me) return { status: 400, body: { error: 'cannot tell which session is "self" — run inside an Overlord session or pass --session' } };
      ref = me;
      body.self = true;
    }
    if (!ref.trim()) return { status: 400, body: { error: 'ref required (overlordId, sessionId or exact name)' } };
    const matches = resolveSessionRef(ref, deps.listLive(), archivedToo ? deps.listArchived() : []);
    if (matches.length === 0) return { status: 404, body: { error: `no session matches "${ref}"` } };
    if (matches.length > 1) return { status: 409, body: { error: `"${ref}" matches ${matches.length} sessions; use an overlordId`, candidates: matches } };
    return matches[0];
  };
  const isReply = (x: SessionRef | AdminReply): x is AdminReply => 'status' in x;

  /** The guards shared by archive and delete. */
  const guard = (s: SessionRef, body: Record<string, unknown>): AdminReply | undefined => {
    const caller = deps.callerOvrId(body);
    if (caller && caller === s.overlordId && !truthy(body.self)) {
      return { status: 403, body: { error: 'that is your own session; name it as self to confirm (ovr session … self)', session: s } };
    }
    if (s.kind === 'live' && s.state === 'working' && !truthy(body.force)) {
      return { status: 423, body: { error: `${s.name || s.overlordId} is working right now; add --force (force: true) to go ahead`, session: s } };
    }
    return undefined;
  };

  app.post('/api/sessions/admin/archive', express.json(), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const s = pick(body, true);
    if (isReply(s)) { res.status(s.status).json(s.body); return; }
    if (s.kind === 'archived') { res.json({ ok: true, alreadyArchived: true, session: s }); return; }
    const blocked = guard(s, body);
    if (blocked) { res.status(blocked.status).json(blocked.body); return; }
    void deps.archive(s.sessionId).then(r => res.status(r.status).json({ ...r.body, session: s }));
  });

  app.post('/api/sessions/admin/unarchive', express.json(), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const s = pick(body, true);
    if (isReply(s)) { res.status(s.status).json(s.body); return; }
    if (s.kind === 'live') { res.status(409).json({ error: 'not archived', session: s }); return; }
    const r = deps.unarchive(s.sessionId);
    res.status(r.status).json({ ...r.body, session: s });
  });

  app.post('/api/sessions/admin/open', express.json(), (req, res) => {
    const s = pick((req.body ?? {}) as Record<string, unknown>, true);
    if (isReply(s)) { res.status(s.status).json(s.body); return; }
    if (s.kind === 'live' && s.state !== 'closed') { res.json({ ok: true, alreadyOpen: true, session: s }); return; }
    if (s.kind === 'archived') {
      const r = deps.unarchive(s.sessionId);
      if (r.status !== 200) { res.status(r.status).json({ ...r.body, session: s }); return; }
    }
    deps.open(s.sessionId).then(
      r => res.status(r.status).json({ ...r.body, session: s }),
      (err: Error) => res.status(500).json({ error: err.message, session: s }),
    );
  });

  app.post('/api/sessions/admin/delete', express.json(), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const s = pick(body, true);
    if (isReply(s)) { res.status(s.status).json(s.body); return; }
    const blocked = guard(s, body);
    if (blocked) { res.status(blocked.status).json(blocked.body); return; }
    if (!truthy(body.yes)) { res.json({ ok: true, dryRun: true, session: s }); return; }
    const via = `via ovr, by ${deps.callerOvrId(body) ?? 'unknown session'}`;
    if (s.kind === 'archived') {
      const r = deps.deleteArchived(s.sessionId, via);
      res.status(r.status).json({ ...r.body, session: s });
      return;
    }
    deps.deleteLive(s.sessionId, `session:delete (${via})`);
    res.json({ ok: true, deleted: true, session: s });
  });
}
