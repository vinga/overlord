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
/** One line in the status badge. */
const BACKGROUND_LABEL_MAX = 80;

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
  // Speech heard aloud (false) vs muted; absent reads as muted.
  if (item.speechMuted === false) out.speechMuted = false;
  // On every item: the client keeps rows that slide out of this tail, and
  // matches them by timestamp.
  if (item.timestamp) out.timestamp = item.timestamp;
  return out;
}

/** What runs in the background, as one short line: the first item's own
 *  description and a count of the rest. No elapsed time — the payload must not
 *  change while nothing does. */
function backgroundLabel(session: Session): string {
  const names = [
    ...(session.backgroundTasks ?? []).map(t => t.description ?? 'Background command'),
    ...(session.activeMonitors ?? []).map(m => m.target || 'Monitor'),
  ];
  if (session.scheduledWakeupAt != null) {
    names.push(session.scheduledWakeupReason ? `Wake-up: ${session.scheduledWakeupReason}` : 'Scheduled wake-up');
  }
  const first = cut(names[0], BACKGROUND_LABEL_MAX);
  return names.length > 1 ? `${first} +${names.length - 1}` : first;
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
  if (session.claudeAuthMode) out.claudeAuthMode = session.claudeAuthMode;
  if (session.sessionType) out.sessionType = session.sessionType;
  if (session.lastMessage) out.lastMessage = cut(session.lastMessage, PREVIEW_MAX);
  if (session.review != null) out.review = session.review;
  if (session.isCompacting) out.isCompacting = true;
  if (session.isCompacting && session.compactIdle) out.compactIdle = true;
  if (session.starred) out.starred = true;
  if (session.viewAttention) out.viewAttention = session.viewAttention;
  if (session.jiraKeys?.length) out.jiraKeys = session.jiraKeys;
  if (session.worktrees?.length) out.worktrees = session.worktrees.slice(0, 1);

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
    out.liteBackgroundLabel = backgroundLabel(session);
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

const isAgent = (s: Session): boolean => s.sessionType !== 'raw' && s.sessionType !== 'note';
const lineage = (s: Session): string => s.overlordId ?? s.sessionId;

/** A room's closed agent sessions, one per lineage, leaving out any lineage
 *  that still has a live session. Newest activity first. */
function inactiveSessions(room: Room): Session[] {
  const live = new Set(room.sessions.filter(s => s.state !== 'closed').map(lineage));
  const byLineage = new Map<string, Session>();
  for (const s of room.sessions) {
    if (s.state !== 'closed' || !isAgent(s) || live.has(lineage(s))) continue;
    const cur = byLineage.get(lineage(s));
    if (!cur || s.lastActivity > cur.lastActivity) byLineage.set(lineage(s), s);
  }
  return [...byLineage.values()].sort((a, b) => (a.lastActivity < b.lastActivity ? 1 : a.lastActivity > b.lastActivity ? -1 : 0));
}

/**
 * Every room is sent, with its live agent sessions. Closed ones are most of an
 * office's records (about 120 here), so they stay out of the stream: a room
 * carries only their count, and the list is fetched when the phone opens the
 * room's "Inactive" group (`liteInactive`). The exception is the session the
 * phone has open — the one with a feed — which is sent whatever its state.
 */
function liteRoom(room: Room, feedLimit: number, focusOvrId?: string): Record<string, unknown> {
  // The full snapshot gives a closed session no feed, so the open one is found
  // by the focus id, not by having a feed.
  const sessions = room.sessions.filter(s => isAgent(s) && (s.state !== 'closed' || (focusOvrId !== undefined && lineage(s) === focusOvrId)));
  const out: Record<string, unknown> = {
    id: room.id,
    name: room.name,
    // For the phone's room actions (hide, new session), which are keyed by folder.
    cwd: room.cwd,
    sessions: sessions.map(s => {
      const lite = liteSession(s, feedLimit);
      // Resuming needs the folder the process runs in.
      if (s.state === 'closed') lite.cwd = s.cwd;
      return lite;
    }),
  };
  const inactive = inactiveSessions(room).length;
  if (inactive > 0) out.inactiveCount = inactive;
  if (room.hidden) out.hidden = true;
  return out;
}

/** The phone's Details sheet: what a person may need about one session,
 *  fetched when the sheet opens, never streamed. Pins (TODOs among them) of
 *  the session and of its room, and the room's branch and PR. */
export function liteSessionDetails(room: Room, session: Session): Record<string, unknown> {
  const out: Record<string, unknown> = {
    sessionId: session.sessionId,
    state: session.state,
    sessionType: session.sessionType,
    startedAt: session.startedAt,
    lastActivity: session.lastActivity,
    cwd: session.cwd,
    roomName: room.name,
    pins: session.pins ?? [],
    views: session.views ?? [],
    roomPins: room.pins ?? [],
    roomCwd: room.cwd,
    roomAnswers: room.answers ?? [],
  };
  if (session.overlordId) out.overlordId = session.overlordId;
  if (session.provider) out.provider = session.provider;
  if (session.claudeAuthMode) out.claudeAuthMode = session.claudeAuthMode;
  if (session.model) out.model = session.model;
  if (session.permissionMode) out.permissionMode = session.permissionMode;
  if (session.inputTokens != null) out.inputTokens = session.inputTokens;
  if (session.contextWindow != null) out.contextWindow = session.contextWindow;
  if (session.compactCount) out.compactCount = session.compactCount;
  if (session.ptyAlive != null) out.ptyAlive = session.ptyAlive;
  if (session.jiraKeys?.length) out.jiraKeys = session.jiraKeys;
  if (session.prRefs?.length) out.prRefs = session.prRefs;
  if (session.subagents?.length) out.subagents = session.subagents.length;
  if (session.backgroundTasks?.length) out.background = backgroundLabel(session);
  // The sheet's "Background" card: which commands run, and their progress.
  if (session.backgroundTasks?.length) out.backgroundTasks = session.backgroundTasks;
  if (session.backgroundProgress?.length) out.backgroundProgress = session.backgroundProgress;
  if (room.gitBranch) out.gitBranch = room.gitBranch;
  if (session.worktrees?.length) out.worktrees = session.worktrees;
  if (room.pullRequest) out.pullRequest = room.pullRequest;
  return out;
}

const INACTIVE_LIST_MAX = 100;

/** The rows of a room's "Inactive" group, fetched on demand. */
export function liteInactive(room: Room): Array<Record<string, unknown>> {
  return inactiveSessions(room).slice(0, INACTIVE_LIST_MAX).map(s => {
    const out: Record<string, unknown> = { sessionId: s.sessionId, state: 'closed', startedAt: s.startedAt, lastActivity: s.lastActivity };
    if (s.overlordId) out.overlordId = s.overlordId;
    if (s.proposedName) out.proposedName = s.proposedName;
    if (s.slug) out.slug = s.slug;
    if (s.provider) out.provider = s.provider;
    if (s.starred) out.starred = true;
    return out;
  });
}

export function toLiteSnapshot(snapshot: OfficeSnapshot, feedLimit: number = LITE_FEED_DEFAULT, focusOvrId?: string): Record<string, unknown> {
  const settings = snapshot.settings as { roomsListOrder?: string[]; roomSessionOrder?: Record<string, string[]> };
  const limit = clampFeedLimit(feedLimit);
  const rooms = snapshot.rooms.map(r => liteRoom(r, limit, focusOvrId));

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
