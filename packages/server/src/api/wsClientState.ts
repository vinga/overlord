import type { WebSocket } from 'ws';

// Per-WS-client state shared between index.ts (broadcast paths) and
// wsHandler.ts (message handlers). All three structures are cleaned up in the
// ws 'close' handler in wsHandler.ts.

/** Tab visibility per client. Default true on connect; clients send
 *  {type:'visibility', visible:false} when document.visibilityState goes
 *  hidden. Snapshot broadcasts skip hidden clients — a full snapshot is
 *  300–600 KB and re-sent up to 5Hz, which ratchets renderer RSS in
 *  backgrounded tabs. A fresh snapshot is pushed on the hidden→visible flip. */
export const wsVisible = new Map<WebSocket, boolean>();

/** ovrIds whose terminal output this client is subscribed to. Populated by
 *  terminal:replay (sent whenever an xterm mounts) and terminal:input/resize;
 *  cleared by terminal:unsubscribe (xterm unmount). terminal:output is only
 *  sent to subscribed clients — unwatched output is served later by the
 *  server-side ptyOutputBuffer replay. */
export const wsTermSubs = new Map<WebSocket, Set<string>>();

/** Clients that never want snapshots (e.g. the LogsPage socket, which only
 *  consumes log:history/log:entry). Opt in via {type:'snapshot:optout'}. */
export const wsSnapshotOptOut = new Set<WebSocket>();

/** ovrId of the session this client currently has open in the detail panel.
 *  Set via {type:'snapshot:focus', ovrId}; cleared when the selection clears.
 *
 *  activityFeed is 71% of the snapshot and only ever rendered for the focused
 *  session, so it is sent for that one session and omitted everywhere else.
 *  Clients MUST re-declare focus on reconnect — `ws.onopen` in useOfficeData —
 *  or the panel comes back empty after a drop. */
export const wsFocus = new Map<WebSocket, string>();

/** Sockets that asked for server logs ({type:'logs:subscribe'} — the LogsPage).
 *  Nobody else renders them; pushing 100 KB of history plus every entry to each
 *  client was pure waste. */
export const wsLogSubs = new Set<WebSocket>();

/** Phone clients (`/ws?lite=1`): they get `toLiteSnapshot`, at most one every
 *  LITE_MIN_INTERVAL_MS, and none of the terminal or log traffic. */
export interface LiteClient {
  /** How many trailing feed items of the focused session to send. */
  feedLimit: number;
  lastSentAt: number;
  /** Last payload sent — an unchanged state is never re-sent. */
  lastPayload: string;
  /** Pending trailing send when a change arrived inside the interval. */
  timer: ReturnType<typeof setTimeout> | null;
}
export const wsLite = new Map<WebSocket, LiteClient>();
export const LITE_MIN_INTERVAL_MS = 2000;

export function subscribeTerminal(ws: WebSocket, ovrId: string): void {
  if (!ovrId) return;
  let subs = wsTermSubs.get(ws);
  if (!subs) {
    subs = new Set();
    wsTermSubs.set(ws, subs);
  }
  subs.add(ovrId);
}

export function clearClientState(ws: WebSocket): void {
  wsVisible.delete(ws);
  wsTermSubs.delete(ws);
  wsSnapshotOptOut.delete(ws);
  wsFocus.delete(ws);
  wsLogSubs.delete(ws);
  const lite = wsLite.get(ws);
  if (lite?.timer) clearTimeout(lite.timer);
  wsLite.delete(ws);
}
