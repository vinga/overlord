/** Incremental phone updates. Off-screen conversations contribute status only. */
export type LiteStatus = 'question' | 'permission' | 'working' | 'background' | 'unread' | 'idle' | 'closed';
interface LiteSession { sessionId: string; overlordId?: string; starred?: boolean; [key: string]: unknown }
interface LiteRoom { sessions: LiteSession[]; [key: string]: unknown }
interface LiteSnapshot { rooms: LiteRoom[]; settings: unknown }
export interface LiteUpdateCache {
  focus?: string;
  structure?: string;
  selected?: string;
  statuses?: Map<string, LiteStatus>;
}
function status(s: LiteSession): LiteStatus {
  if (s.state === 'closed') return 'closed';
  if (s.needsPermission) return 'permission';
  if (s.pendingQuestion && !s.questionStale) return 'question';
  if (s.state === 'working' || s.state === 'thinking') return 'working';
  if (s.liteBackground) return 'background';
  return s.state === 'waiting' && s.review == null ? 'unread' : 'idle';
}

export function prepareLiteUpdate(cache: LiteUpdateCache, input: Record<string, unknown>, focus?: string, forceFull = false): string | undefined {
  const next = input as unknown as LiteSnapshot;
  const sessions = next.rooms.flatMap(r => r.sessions);
  const selected = sessions.find(s => (s.overlordId ?? s.sessionId) === focus);
  const selectedJson = JSON.stringify(selected);
  // Changes to membership, names or ordering still refresh the list baseline.
  const structure = JSON.stringify({ settings: next.settings, rooms: next.rooms.map(r => ({
    ...r, sessions: r.sessions.map(s => ({
      sessionId: s.sessionId, overlordId: s.overlordId, starred: s.starred,
      proposedName: s.proposedName, slug: s.slug, provider: s.provider,
      sessionType: s.sessionType, startedAt: s.startedAt,
    })),
  })) });
  const statuses = new Map(sessions.filter(s => s.starred && s !== selected).map(s => [s.sessionId, status(s)]));
  const full = forceFull || !focus || cache.focus !== focus || cache.structure !== structure;
  const changes = [...statuses].filter(([id, value]) => cache.statuses?.get(id) !== value)
    .map(([sessionId, value]) => ({ sessionId, status: value }));
  const selectedChanged = cache.selected !== selectedJson;
  cache.focus = focus; cache.structure = structure; cache.selected = selectedJson; cache.statuses = statuses;
  if (full) return JSON.stringify({ type: 'snapshot', ...input });
  if (!selectedChanged && changes.length === 0) return undefined;
  return JSON.stringify({ type: 'snapshot:lite-update', ...(selectedChanged && selected ? { session: selected } : {}),
    ...(changes.length ? { statuses: changes } : {}) });
}
