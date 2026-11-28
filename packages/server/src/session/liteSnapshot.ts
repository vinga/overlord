import type { ActivityItem, OfficeSnapshot, Room, Session } from '../types.js';

/**
 * The snapshot a phone gets (`/ws?lite=1`).
 *
 * The full snapshot is 250–600 KB re-sent several times a second: every field of
 * every session, PR and Jira metadata, settings. Over a mobile connection that
 * is hundreds of MB an hour. The phone shell shows a session list and one
 * conversation, so it gets exactly the fields those two screens read — same
 * names and nesting as the full snapshot, a strict subset.
 *
 * No timestamp of its own: two calls on unchanged state must serialize to the
 * same string, because the broadcaster skips a payload the client already has.
 */

export const LITE_FEED_DEFAULT = 60;
export const LITE_FEED_MAX = 2000;
const LITE_FEED_MIN = 20;

/** Message text is what the user reads; cap only runaway pastes. */
const MESSAGE_MAX = 12_000;
/** Tool calls and thinking render as a one-line step. */
const STEP_MAX = 200;
/** The list shows two lines of the last reply. */
const PREVIEW_MAX = 140;

export function clampFeedLimit(value: unknown): number {
  const n = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(n)) return LITE_FEED_DEFAULT;
  return Math.max(LITE_FEED_MIN, Math.min(LITE_FEED_MAX, Math.floor(n)));
}

const cut = (text: string | undefined, max: number): string => {
  const value = text ?? '';
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

function liteItem(item: ActivityItem): Record<string, unknown> {
  // Visible thinking is the agent's narration between tool calls — read as
  // text on every client, so it keeps its length like a message.
  const isProse = item.kind === 'message' || item.kind === 'speech' || (item.kind === 'thinking' && item.visible === true);
  const out: Record<string, unknown> = {
    kind: item.kind,
    content: cut(item.content, isProse ? MESSAGE_MAX : STEP_MAX),
  };
  if (item.visible) out.visible = true;
  if (item.role) out.role = item.role;
  if (item.toolName) out.toolName = item.toolName;
  if (item.isError) out.isError = true;
  if (item.isRedacted) out.isRedacted = true;
  // On every item: the client keeps rows that slide out of this tail, and
  // matches them by timestamp.
  if (item.timestamp) out.timestamp = item.timestamp;
  return out;
}

function liteSession(session: Session, feedLimit: number): Record<string, unknown> {
  const out: Record<string, unknown> = {
    sessionId: session.sessionId,
    state: session.state,
    startedAt: session.startedAt,
  };
  if (session.overlordId) out.overlordId = session.overlordId;
  if (session.proposedName) out.proposedName = session.proposedName;
  if (session.slug) out.slug = session.slug;
  if (session.provider) out.provider = session.provider;
  if (session.sessionType) out.sessionType = session.sessionType;
  if (session.lastMessage) out.lastMessage = cut(session.lastMessage, PREVIEW_MAX);
  if (session.review != null) out.review = session.review;
  if (session.isCompacting) out.isCompacting = true;
  if (session.starred) out.starred = true;
  if (session.jiraKeys?.length) out.jiraKeys = session.jiraKeys;

  if (session.needsPermission) {
    out.needsPermission = true;
    if (session.permissionPromptText) out.permissionPromptText = session.permissionPromptText;
    if (session.isLimitPrompt) out.isLimitPrompt = true;
  }
  if (session.pendingQuestion) {
    out.pendingQuestion = session.pendingQuestion;
    if (session.questionStale) out.questionStale = true;
  }
  // One flag in place of the task, monitor and wakeup lists the desktop renders.
  if ((session.backgroundTasks?.length ?? 0) > 0
    || (session.activeMonitors?.length ?? 0) > 0
    || session.scheduledWakeupAt != null) {
    out.liteBackground = true;
  }

  // Only the focused session carries a feed in the full snapshot; keep its tail.
  const feed = session.activityFeed;
  if (feed) {
    const offset = Math.max(0, feed.length - feedLimit);
    out.activityFeed = (offset > 0 ? feed.slice(offset) : feed).map(liteItem);
    // Index of the first item in the full feed — the client keys rows by it, so
    // a sliding window does not remount every row on each new item.
    out.feedOffset = offset;
    if (session.feedTruncated || offset > 0) out.feedTruncated = true;
  }
  return out;
}

/** The phone lists live agents only: no closed sessions (most of an office's
 *  records), no raw shells, no notes. */
const listed = (s: Session): boolean =>
  s.state !== 'closed' && s.sessionType !== 'raw' && s.sessionType !== 'note';

function liteRoom(room: Room, feedLimit: number): Record<string, unknown> | null {
  const sessions = room.sessions.filter(listed);
  if (sessions.length === 0) return null;
  const out: Record<string, unknown> = {
    id: room.id,
    name: room.name,
    sessions: sessions.map(s => liteSession(s, feedLimit)),
  };
  if (room.hidden) out.hidden = true;
  return out;
}

export function toLiteSnapshot(snapshot: OfficeSnapshot, feedLimit: number = LITE_FEED_DEFAULT): Record<string, unknown> {
  const settings = snapshot.settings as { roomsListOrder?: string[]; roomSessionOrder?: Record<string, string[]> };
  const limit = clampFeedLimit(feedLimit);
  const rooms = snapshot.rooms
    .map(r => liteRoom(r, limit))
    .filter((r): r is Record<string, unknown> => r !== null);

  // The shared order, cut down to what is being sent. The phone sorts with it
  // straight from the snapshot and never writes it back, so a partial list
  // cannot overwrite the full one.
  const roomIds = new Set(rooms.map(r => r.id as string));
  const liteSettings: Record<string, unknown> = {};
  if (settings.roomsListOrder) {
    liteSettings.roomsListOrder = settings.roomsListOrder.filter(id => roomIds.has(id));
  }
  if (settings.roomSessionOrder) {
    const order: Record<string, string[]> = {};
    for (const room of rooms) {
      const stored = settings.roomSessionOrder[room.id as string];
      if (!stored) continue;
      const present = new Set((room.sessions as Array<{ overlordId?: string; sessionId: string }>).map(s => s.overlordId ?? s.sessionId));
      const kept = stored.filter(id => present.has(id));
      if (kept.length > 0) order[room.id as string] = kept;
    }
    liteSettings.roomSessionOrder = order;
  }
  return { lite: true, rooms, settings: liteSettings };
}
