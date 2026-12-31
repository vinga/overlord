// VoiceInputConfig lives with the settings store that validates it; imported
// type-only, so no runtime dependency and no cycle.
import type { VoiceInputConfig } from './session/globalSettingsStore.js';

export interface DeskSpan { w: number; h: number }

export type PinKind = 'ticket' | 'pr' | 'branch' | 'link' | 'file' | 'text' | 'todo';
/** A link pinned to a session or a room. */
export interface Pin {
  id: string;
  url: string;
  title: string;
  kind: PinKind;
  /** Text and TODO pins: the pinned text; `url` is ''. */
  text?: string;
  /** TODO pins: checked off, when, and by whom. */
  done?: boolean;
  doneAt?: number;
  doneBy?: 'user' | 'agent';
  /** TODO pins: whose item it is. Absent = the user's. Anyone may check it. */
  owner?: 'user' | 'agent';
  /** Step-group TODOs (PUT /api/todos/group): the group's key and label. A
   *  grouped pin is written only by its group — read-only everywhere else. */
  group?: string;
  groupTitle?: string;
  /** Step-group TODOs: closed without doing it. */
  skipped?: boolean;
  /** Step-group TODOs: why it was skipped, or a remark on a done step. */
  note?: string;
  createdAt: number;
}
export const DESK_SPAN_MAX = { w: 3, h: 4 } as const;

export function isDeskSpan(v: unknown): v is DeskSpan {
  if (!v || typeof v !== 'object') return false;
  const { w, h } = v as Record<string, unknown>;
  return Number.isInteger(w) && Number.isInteger(h)
    && (w as number) >= 1 && (w as number) <= DESK_SPAN_MAX.w
    && (h as number) >= 1 && (h as number) <= DESK_SPAN_MAX.h;
}

export type WorkerState = 'working' | 'thinking' | 'waiting' | 'closed';
// Include 'aider' to support Aider provider sessions (MVP: detection/tracking only, no Overlord spawn).
export type SessionProvider = 'claude' | 'codex' | 'aider' | 'opencode' | 'antigravity';
/** Providers Overlord spawns as a plain PTY of their own binary (no Claude
 *  name marker); their transcript, when they have one, is linked after spawn. */
export type ManagedProvider = 'opencode' | 'codex' | 'antigravity';
export function isManagedProvider(p: string | undefined): p is ManagedProvider {
  return p === 'opencode' || p === 'codex' || p === 'antigravity';
}

/** 'speech': a `say` call swallowed while agents' voice is muted — shown as text.
 *  'summary': a conversation summary generated aside (see ai/sideTasks.ts). */
export type ActivityItemKind = 'message' | 'tool' | 'thinking' | 'compact' | 'recap' | 'speech' | 'summary';

export interface ActivityItem {
  kind: ActivityItemKind;
  role?: 'user' | 'assistant';  // for kind='message'
  content: string;               // message text OR tool description
  /** kind='speech': true = swallowed or cut off by mute; false = heard aloud. */
  speechMuted?: boolean;
  toolName?: string;             // for kind='tool'
  oldString?: string;            // for Edit tool calls
  newString?: string;            // for Edit tool calls
  // Cut at MAX_CONTENT_LENGTH. The diff viewer locates an edit by searching the
  // file for newString, which can never match once truncated — it needs to tell
  // that apart from "the file changed since".
  oldStringTruncated?: boolean;
  newStringTruncated?: boolean;
  isRedacted?: boolean;
  /** for kind='thinking': the text is a visible one-line narration the TUI
   *  prints inline (Fable / Mythos), not collapsed reasoning. */
  visible?: boolean;
  contentTruncated?: boolean;    // content was cut at MAX_MESSAGE_LENGTH; full text only in transcript
  inputJson?: string;            // full tool input as JSON (truncated)
  resultJson?: string;           // tool result content (truncated to 2000 chars)
  isError?: boolean;             // true if tool_result had is_error: true
  /** for Bash(run_in_background) tool items: join key with BackgroundProgress */
  toolUseId?: string;
  durationMs?: number;           // for kind='tool': how long the tool call took
  timestamp?: string;            // ISO timestamp of when this entry occurred
  compactMeta?: { trigger: string; preTokens: number }; // for kind='compact'
  /** for kind='message', role='user': this turn was relayed from a Claude Code
   *  teammate with this teammate_id. `content` is the unwrapped body. */
  teammateId?: string;
  /** for kind='message', role='user': the summary Claude Code writes after a
   *  compaction. Its timestamp can be older than the messages before it. */
  isCompactSummary?: boolean;
}

export interface Subagent {
  agentId: string;
  agentType: string;
  description: string;
  state: WorkerState;
  lastActivity: string;
  activityFeed?: ActivityItem[];
  model?: string;
}

export interface PendingQuestionOption {
  label: string;
  description?: string;
  preview?: string;
  /** True for the options the AskUserQuestion TUI appends itself ("Type something",
   *  "Chat about this"). They are not model-authored, and answering them requires a
   *  follow-up free-text injection rather than a plain Enter. */
  builtin?: boolean;
  /** The "Type something" row: an inline text field in the TUI. Typing on it answers
   *  with that text (and, in a multi-select, ticks the row). Without it a builtin is
   *  "Chat about this", which dismisses the question set. */
  freeText?: boolean;
  /** Screen-only, multi-select: the row's checkbox is ticked on screen. */
  checked?: boolean;
  /** Screen-only: text already typed into the "Type something" row. */
  value?: string;
}

export interface PendingQuestion {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: PendingQuestionOption[];
  /** Screen-only: TUI row the `❯` caret is on. Rows are the options in order, with a
   *  multi-select's unnumbered "Next"/"Submit" row counted between the "Type something"
   *  row and "Chat about this". Arrow injection moves relative to this. */
  cursor?: number;
}

/** All questions from one AskUserQuestion tool call */
export interface PendingQuestionSet {
  questions: PendingQuestion[];
  /** Which TUI dialog this came from. Absent/'ask' = the AskUserQuestion tool menu.
   *  'system' = a CLI-owned modal (the resume-from-summary / compaction choice shown
   *  when reattaching to a long session). Same arrow-key mechanics, but a system
   *  modal has no built-in "Type something" rows and no review/submit step, so the
   *  client must neither synthesize the former nor auto-send the latter. */
  /** 'agy' = Antigravity's ask_question menu: arrows + Enter pick (Enter on the
   *  last question submits), Space ticks a multi-select and Enter submits all from
   *  any row, "Write-in..." opens a text field on Enter. No review step. */
  kind?: 'ask' | 'system' | 'agy';
  /** The assistant text rendered directly above the menu in the TUI. Claude flushes
   *  nothing of an AskUserQuestion turn to the transcript until the question is
   *  answered — text block included — so while the menu is up this is the only
   *  source of the preamble. Screen-derived only; undefined on transcript sets,
   *  where the real assistant message is already in the feed. */
  preamble?: string;
  /** Screen-only: where the shown question sits among the TUI's tabs
   *  (`←  ☒ Fruits  ☐ Color  ✔ Submit  →`). The screen holds one question at a time,
   *  so this — not `questions.length` — says whether answering it is the last step. */
  step?: { index: number; count: number };
}

/** An in-flight Monitor tool_use — emitted while the tool has no tool_result yet. */
export interface ActiveMonitor {
  toolUseId: string;
  target: string;        // best-effort: input.description ?? input.shellId ?? input.taskId ?? input.id ?? ''
  startedAt?: string;    // ISO timestamp of the tool_use
  until?: string;        // input.until regex, if any
  /** Harness task id ("Monitor started (task X…") — join key with the
   *  <task-id> of the event / stream-ended notifications. Absent for the
   *  older streaming Monitor (no tool_result until it ends). */
  taskId?: string;
  /** Epoch ms when the harness expires the watch (input.timeout_ms, else the
   *  "expires in Nm" of the launch result, else 30m). */
  expiresAt?: number;
  /** Newest `<event>` payload delivered for this monitor, and when. */
  lastEvent?: string;
  lastEventAt?: string;
}

/** A `Bash(run_in_background: true)` command that was launched and has not yet
 *  reported a <task-notification>. Present ⇒ the session is idle on purpose:
 *  the harness re-invokes it when the command exits. */
export interface BackgroundTask {
  toolUseId: string;      // Bash tool_use id — join key with <tool-use-id>
  taskId: string;         // shell id, e.g. "bw5hy60h4"
  description?: string;   // Bash `description` input — label for the bubble
  command?: string;       // Bash `command` input, first 500 chars — shown until the first output line
  startedAt?: string;     // ISO timestamp of the tool_use
  outputFile?: string;    // …/tasks/<taskId>.output
  lastOutputAt?: number;  // epoch ms — mtime of outputFile, liveness hint
}

/** One `::progress id=…::` row on a background-task card (see progressParser). */
export interface ProgressRow {
  id: string;
  label?: string;
  step?: number;
  max?: number;
  pct?: number;
  state?: string;
  message: string;
  at: number;             // epoch ms the line was read
  final?: 'done' | 'fail' | 'stopped';
}

export type BackgroundProgressStatus = 'running' | 'done' | 'failed' | 'stopped';

/** Progress card for a background Bash command, live or finished. Built by
 *  progressStore from the command's output file; persisted under
 *  ~/.claude/overlord/progress so it outlives /tmp and server restarts. */
export interface BackgroundProgress {
  toolUseId: string;
  taskId: string;
  description?: string;
  command?: string;
  startedAt?: string;
  endedAt?: number;
  status: BackgroundProgressStatus;
  rows: ProgressRow[];
  lastLine?: string;
  lineCount: number;
  lastAt?: number;
  /** 'push': reported over POST /api/progress (bin/ovr-watch, any provider) —
   *  no launching tool call, so it lives only in the dock and history. */
  source?: 'output' | 'push';
}

export type ProgressHistoryEntry =
  | { t: 'meta'; toolUseId: string; taskId: string; description?: string; command?: string; startedAt?: string; source?: 'output' | 'push' }
  | { t: 'line'; at: number; text: string; row?: ProgressRow }
  | { t: 'end'; at: number; status: BackgroundProgressStatus };

export interface Task {
  taskId: string;         // e.g. "{sessionId}-1"
  sessionId: string;
  sessionName?: string;   // display name of the session at task creation time
  title?: string;         // 5–8 word Haiku-generated title
  summary?: string;       // 1-sentence completion summary
  state: 'active' | 'done';
  createdAt: string;      // ISO
  completedAt?: string;   // ISO
  accepted?: boolean;
  kind?: 'task' | 'plan'; // undefined = 'task' (back-compat)
  planContent?: string;   // full plan markdown (kind='plan')
  planToolUseId?: string; // dedup key from ExitPlanMode tool_use.id
  planStatus?: 'approved' | 'rejected' | 'pending'; // only for kind='plan'
}

/** Plan metadata carried in the WS snapshot. The `body` is NOT included — it is
 *  fetched on demand via GET /api/artifacts/:artifactId. See buildPlansByOvr. */
export interface PlanSummary {
  artifactId: string;
  title: string;
  status: string;
  claudePlanToolUseId?: string;
  updatedAt: string;
}

/**
 * Avatar glyphs a worker can wear. Single source of truth — the `WorkerIcon`
 * type is derived from it and every validation site (`PUT /api/sessions/:id/icon`,
 * `POST /api/sessions/spawn`, WS `terminal:spawn`) goes through `isWorkerIcon`,
 * so adding a glyph here is the only server-side edit needed.
 *
 * `packages/client/src/types.ts` keeps a parallel copy (separate package, no
 * cross-package import) — kept honest by the drift test in
 * `session/__tests__/spawnIcon.test.ts`.
 */
export const WORKER_ICONS = ['user', 'ticket', 'story', 'bug', 'task', 'investigate', 'notes', 'done', 'btw', 'docs', 'config', 'teach', 'release', 'dashboard'] as const;

/** Avatar glyph for a worker. `undefined` means 'user' (default person glyph). */
export type WorkerIcon = typeof WORKER_ICONS[number];

export function isWorkerIcon(value: unknown): value is WorkerIcon {
  return typeof value === 'string' && (WORKER_ICONS as readonly string[]).includes(value);
}

/** User-set review marker on a session. There is deliberately no 'done' — a
 *  session is never "finished" from the office's point of view. */
export type SessionReview = 'read';

/** A git worktree a session created, as shown in the UI. */
export interface SessionWorktree {
  path: string;
  /** Folder name. */
  name: string;
  /** Checked-out branch, or a short hash when detached. */
  branch?: string;
}

export interface Session {
  sessionId: string;
  overlordId: string;   // stable identifier across /clear and compaction; assigned once per lineage
  sessionHistory?: Array<{ sessionId: string; attachedAt: number }>;  // all Claude UUIDs ever attached to this ovrId
  provider?: SessionProvider;
  claudeAuthMode?: 'subscription' | 'api';
  providerSessionId?: string;   // provider-native session ID (eg. OpenCode ses_...)
  slug?: string;
  proposedName?: string;
  pid: number;
  startedAt: number;
  cwd: string;
  state: WorkerState;
  lastActivity: string;
  lastMessage?: string;
  activityFeed?: ActivityItem[];
  feedTruncated?: boolean;
  /** True when this session has any activity at all. Sent for EVERY session;
   *  `activityFeed` is sent only for the focused one, so cards that used to test
   *  `activityFeed.length > 0` must use this instead. */
  hasActivity?: boolean;
  ptyCompactItems?: ActivityItem[];  // compact items sourced from PTY output, merged into activityFeed
  /** Muted `say` calls (kind 'speech'), merged into activityFeed. In memory only. */
  mutedSpeechItems?: ActivityItem[];
  /** Summaries generated aside (kind 'summary'), merged into activityFeed.
   *  Seeded from OverlordSession.sideSummaries on rebuild. */
  sideItems?: ActivityItem[];
  /** Snapshot only: the newest of `sideItems` (Q&A "Summary" tab). */
  lastSummary?: { content: string; timestamp: string };
  /** Summary history, newest first. Sent only for the focused session. */
  summaryHistory?: { content: string; timestamp: string }[];
  /** A title/summary running in the hidden query worker, or the last one failed. */
  sideTask?: { kind: 'title' | 'summary'; state: 'running' | 'failed'; error?: string };
  ptyCompactBaseline?: number;  // compactCount at the moment PTY detected "Compacting conversation"; keeps isCompacting sticky until a new boundary lands
  ptyCompactBaselineAt?: number;  // Date.now() of baseline snapshot; used for TTL safety release
  ptyCompactBoundarySeen?: boolean;  // transcript's isCompacting seen true while baseline held — release when it goes back to false
  model?: string;
  inputTokens?: number;
  /** Context size the agent itself reports (Codex). Absent: the client guesses. */
  contextWindow?: number;
  compactCount?: number;
  isCompacting?: boolean;
  /** The compaction started with the transcript quiet — Claude Code's idle compaction. */
  compactIdle?: boolean;
  ideName?: string;
  sessionType: 'embedded' | 'bridge' | 'plain' | 'ide' | 'raw' | 'note';
  /** teammate_id of the Claude Code lead driving this session — set when the first
   *  user turn is a `<teammate-message>` hand-off. Derived from the transcript head
   *  on every read, never persisted. */
  teammateId?: string;
  /** This session's own name in its Claude Code team (e.g. "impl-2840"). */
  teammateName?: string;
  /** sessionId of the team's lead, from `~/.claude/teams/<team>/config.json`. */
  teamLeadSessionId?: string;
  replacedBy?: string;
  color: string;
  icon?: WorkerIcon;
  /** Desk card size in room grid cells (w 1–3, h 1–4). Unset = 1×1. */
  deskSpan?: DeskSpan;
  /** Group (tag) the session is filed under in the side room list. Unset = ungrouped. */
  group?: string;
  /** Starred by the user: also listed in the virtual "Starred" room above the
   *  room chips, on every device. Unset = not starred. */
  starred?: boolean;
  /** Close or archive requested while it was working: runs once it stops
   *  working (session/pendingStop.ts). Unset = none. */
  pendingStop?: { action: 'close' | 'archive'; at: number };
  /** Pinned links, from the OverlordSession record. */
  pins?: Pin[];
  /** Pinned views, from the OverlordSession record. */
  views?: SessionView[];
  /** Derived from `views`: how many things in them wait on the user. Absent = none. */
  viewAttention?: number;
  subagents: Subagent[];
  resumedFrom?: string;
  needsPermission?: boolean;
  permissionPromptText?: string;
  isLimitPrompt?: boolean;
  /** Slash command the user typed that Claude Code rejected ("Unknown command: /x").
   *  Screen-grid derived (never in the transcript); transient/live-only, not persisted.
   *  Cleared on the next real activity. */
  unknownCommand?: string;
  permissionApprovedAt?: number;  // timestamp ms — suppress re-detection for 30s
  permissionMode?: string;
  permissionModeLockedUntil?: number;  // timestamp ms — screen-detected mode, blocks transcript overwrite
  pendingQuestion?: PendingQuestionSet;
  // A pending AskUserQuestion detected from the live PTY screen (not the transcript —
  // Claude only writes the tool_use to the transcript after it's answered). Used as the
  // pendingQuestion fallback so a live TUI question still surfaces in the UI.
  screenQuestion?: PendingQuestionSet;
  /** True ⇒ we can read this session's screen and it is NOT showing an AskUserQuestion
   *  menu. A transcript-derived pendingQuestion is then stale: the TUI already moved on
   *  (answered elsewhere, declined, Esc), so injecting arrows/Enter would land on the
   *  ordinary composer and do nothing. Undefined ⇒ no screen evidence either way. */
  screenQuestionAbsent?: boolean;
  /** Snapshot-only: pendingQuestion is transcript-derived but the live screen shows
   *  no menu — render it read-only; clicking an option cannot reach the TUI. */
  questionStale?: boolean;
  activeMonitors?: ActiveMonitor[];
  /** Epoch ms when a pending ScheduleWakeup fires. Present ⇒ the session is
   *  idle on purpose (dynamic /loop pacing) — UI shows "scheduled" instead of
   *  "waiting". Survives user interjections (the wakeup still fires); cleared
   *  by a newer ScheduleWakeup (incl. stop) or expiry (fire time + 30s). */
  scheduledWakeupAt?: number;
  /** Epoch ms when that ScheduleWakeup call was made — the desk badge shows the
   *  elapsed sleep time measured from here. */
  scheduledWakeupSetAt?: number;
  /** The `reason` string of that pending wakeup — one sentence, shown in the UI. */
  scheduledWakeupReason?: string;
  /** In-flight `Bash(run_in_background: true)` commands. Present ⇒ the session is
   *  waiting on the harness re-invoke, not on the user — UI shows "running"
   *  instead of "waiting". Cleared by the matching <task-notification>. */
  backgroundTasks?: BackgroundTask[];
  /** Progress cards for background commands, live and recently finished. Only
   *  the focused session carries finished ones (see composeSession). */
  backgroundProgress?: BackgroundProgress[];
  /** JIRA-shaped ticket keys mined from this session's transcript. Union-merged
   *  across reads — keys seen earlier in the conversation but no longer in the
   *  tail window persist here. Wiped on /clear (transcriptTruncated). */
  jiraKeys?: string[];
  /** Pull requests this session touched, as `owner/repo#number`. Detected from PR
   *  URLs anywhere in the transcript (assistant + tool output included) and/or
   *  pinned by hand. Union-merged across reads. Cap 10. */
  prRefs?: string[];
  /** The prRefs this session opened itself (`gh pr create` output), as opposed
   *  to PRs it only mentioned. Union across reads, wiped on /clear. Cap 10. */
  prRefsAuthored?: string[];
  /** Branches this session pushed, as `owner/repo:branch` — parsed from `git
   *  push` output, so the repo is the push target, not the cwd. Union across
   *  reads, newest last, wiped on /clear. Cap 10. */
  branches?: string[];
  /** Folders of the git worktrees this session created, last used last. Server
   *  side only — clients get `worktrees`. */
  worktreePaths?: string[];
  /** The ones that still exist, last used first. Filled per snapshot. */
  worktrees?: SessionWorktree[];
  /** Skill/command names invoked in this session (union across transcript reads).
   *  Wiped on /clear (transcriptTruncated). */
  skillsUsed?: string[];
  /** Per-session voice-control override, mirrored from the OverlordSession
   *  record so the client can resolve the effective config without a fetch. */
  voiceOverride?: Partial<VoiceInputConfig>;
  /** User-set review marker. 'read' silences the pulsing WAITING bubble and
   *  auto-clears on the next turn. */
  review?: SessionReview;
  /** Folder of the room this session is shown in, when the user (or the agent,
   *  `ovr room move`) moved it out of its own `cwd` room. The process still
   *  runs in `cwd`. Mirrored from the OverlordSession record. */
  roomCwd?: string;
  /** Its home room when that is not `cwd` (it runs in a worktree of that repo). */
  homeRoomCwd?: string;
  latestPlan?: PlanSummary;
  /** ISO timestamp of the newest user message in the UNTRIMMED activity feed.
   *  Client uses it to confirm optimistic echoes even when the real message has
   *  scrolled out of the 30-item snapshot tail. */
  lastUserMessageTs?: string;
  /** Who wrote the newest message: you or the agent. `lastUserText`: your newest message (300 chars). */
  lastSpeaker?: 'user' | 'agent';
  lastUserText?: string;
  /** The agent's newest message for the list's hover card: head (150) + … + tail (500). */
  lastAgentText?: string;
  /** Rolling Haiku-generated summary of what the session is working on. Replaces requestSummary and completionSummary on the worker card. */
  intent?: string;
  /** @deprecated Use Task.title instead. Kept for backwards-compat with aiClassifier. */
  requestSummary?: string;
  isWorker?: boolean;
  staleCount?: number;

  // Bridge connection metadata (populated when sessionType === 'bridge')
  bridgePipeName?: string;   // e.g. "overlord-new-mnqs8m2f" — the named pipe identifier
  bridgeMarker?: string;     // e.g. "brg-mnqs8m2f" — the ___BRG: marker from session name
  bridgeTty?: string;        // e.g. "/dev/ttys003" — TTY of the Terminal.app tab (macOS only)
  bridgeDead?: boolean;      // true when output pipe exhausted all retries — terminal feed is gone

  // PTY/embedded connection metadata (populated when sessionType === 'embedded')
  ptySessionId?: string;     // e.g. "pty-abc123" — the PTY manager's session ID
  transcriptPath?: string;
  /** True when sessionType==='embedded' AND a PTY is currently registered for this
   *  ovrId in `ovrToPty`. After a server restart, persisted sessionType stays
   *  'embedded' but no PTY exists — client uses this flag to show "reopen"
   *  instead of a live terminal. */
  ptyAlive?: boolean;

  // Raw shell history-only marker — revived from disk log on startup, no live PTY.
  // User can click "Restart shell" in DetailPanel to spawn a fresh shell at original cwd.
  historyOnly?: boolean;

  // PTY input tracking — set when user types in the terminal without pressing Enter
  ptyInputPendingSince?: number;  // ms epoch when pending input started; cleared on Enter

  // Timestamp when session was added to state (used by GC to avoid premature removal)
  loadedAt?: number;
}

/** One attached Claude session UUID in the overlord's lineage. */
export interface LineageEntry {
  sessionId: string;
  attachedAt: number;
  transcriptPath?: string;
  reason?: 'initial' | 'clear' | 'compact' | 'resume';
}

/** Per-history-entry transcript copy made at archive time. */
export interface ArchivedTranscript {
  sessionId: string;
  /** Path under `~/.claude/overlord/archive/{slug}/{overlordId}/{sid}.jsonl` */
  path: string;
}

export interface PullRequestSnapshot {
  number: number;
  url: string;
  title: string;
  state: string;
  isDraft: boolean;
}

/**
 * Persisted per-overlord entity — one `{overlordId}.json`.
 *   Active:   `~/.claude/overlord/overlord-sessions/{overlordId}.json`
 *   Archived: `~/.claude/overlord/overlord-sessions-archive/{overlordId}.json`
 *
 * Keyed by `overlordId` (stable across /clear and /compact). Each /clear or /compact
 * appends to `lineage.history` and updates `lineage.currentSessionId`.
 *
 * Durable work fields (intent, notes, tasks, review) are at the overlord level so
 * they carry through clears; they never reset when a new sessionId attaches.
 *
 * Archived state is signalled two ways that must agree:
 *   1. File lives in `overlord-sessions-archive/` (primary signal — cheap to list)
 *   2. `archive` block is populated (frozen snapshot: roomId, name, gitBranch, PR, transcripts)
 */
export interface OverlordSession {
  /** Explicit per-session Claude billing; never selected automatically. */
  claudeAuthMode?: 'subscription' | 'api';
  /** Source conversation copied when continuing with a new agent. */
  continuedFrom?: string;
  overlordId: string;
  cwd: string;
  startedAt: number;
  color: string;
  icon?: WorkerIcon;
  /** Desk card size in room grid cells (w 1–3, h 1–4). Unset = 1×1. */
  deskSpan?: DeskSpan;
  /** Group (tag) the session is filed under in the side room list. Unset = ungrouped. */
  group?: string;
  /** Starred by the user: also listed in the virtual "Starred" room above the
   *  room chips, on every device. Unset = not starred. */
  starred?: boolean;
  /** Close or archive requested while it was working: runs once it stops
   *  working (session/pendingStop.ts). Unset = none. */
  pendingStop?: { action: 'close' | 'archive'; at: number };
  proposedName?: string;

  /** Atomic unit — currentSessionId and history must stay in sync. */
  lineage: {
    currentSessionId: string;
    history: LineageEntry[];
  };

  provider?: SessionProvider;
  sessionType: 'embedded' | 'bridge' | 'plain' | 'ide' | 'raw' | 'note';
  providerSessionId?: string;
  model?: string;
  slug?: string;
  resumedFrom?: string;
  replacedBy?: string;
  bridgeMarker?: string;
  bridgePipeName?: string;
  historyOnly?: boolean;
  /** Notepad sessions only: user closed the note (card dims). Editing reopens it. */
  noteClosed?: boolean;
  /** Links pinned to this session (ticket, PR, branch, any URL). */
  pins?: Pin[];
  /** Views pinned in the right column (see SessionView). */
  views?: SessionView[];
  /** Views the user closed, newest first (max 8): a chip in the conversation
   *  brings one back. Record only, never in the snapshot. */
  closedViews?: SessionView[];
  /** When a view was last removed: marker blocks in older messages are ignored. */
  viewsClearedAt?: number;

  lastActivity?: string;
  lastMessage?: string;

  /** Body of the most recently applied <<overlord:title>>…<</overlord:title>> sentinel.
   *  Used to dedupe sentinel-driven renames across transcript rereads and restarts:
   *  the apply path is a no-op when the extracted title matches this. */
  titleSentinel?: string;
  /** Waiting for its first message, whose first N words become the title.
   *  Cleared once that happens, or by any other rename. */
  autoTitleWords?: number;
  /** Summaries generated aside (newest last). Full history survives a restart. */
  sideSummaries?: { content: string; timestamp: string }[];

  intent?: string;
  intentTurnCount?: number;
  intentUpdatedAt?: number;
  notes?: string;
  /** Persisted JIRA-shaped ticket keys (union across transcript reads). Wiped on /clear. */
  jiraKeys?: string[];
  /** Keys the user explicitly dismissed via the chip × button. The transcript
   *  scanner will keep finding them; mergeJiraKeys filters this set out so
   *  dismissed keys don't reappear on the next read. Cap 50, recent-first. */
  jiraKeysDismissed?: string[];
  /** Keys the user added by hand via the `+` button on an inline ticket key in
   *  the conversation feed. Merged ahead of scanned keys and never evicted by
   *  them; exempt from jiraKeysDismissed (pinning is the un-dismiss). Wiped on
   *  /clear. Cap 5. */
  jiraKeysPinned?: string[];
  /** The user's ticket order (↑/↓ in the context column). Keys listed here
   *  lead jiraKeys in this order; the rest keep their place. Cap 20. */
  ticketOrder?: string[];
  /** Persisted PR refs (`owner/repo#number`), union across transcript reads.
   *  On /clear this is recomputed down to prRefsPinned — the scanner's history
   *  is gone, but a hand-pinned PR is a statement about the work, not about the
   *  transcript. Cap 5. */
  prRefs?: string[];
  /** Refs the user dismissed via the chip × button. The scanner keeps finding
   *  them in the tail; mergePrRefs filters this set out. Cap 50, recent-first. */
  prRefsDismissed?: string[];
  /** Refs the user added by hand via the `+` button on a PR link in the feed.
   *  Lead the merge, exempt from prRefsDismissed (pinning is the un-dismiss),
   *  survive /clear. Cap 5. */
  prRefsPinned?: string[];
  /** See Session.prRefsAuthored / Session.branches. */
  prRefsAuthored?: string[];
  branches?: string[];
  /** See Session.worktreePaths. Survives /clear: the worktree is still there. */
  worktreePaths?: string[];
  /** Persisted skill/command names invoked in this session (union across
   *  transcript reads). Wiped on /clear. */
  skillsUsed?: string[];

  /** Per-session voice-control override. Merged over the global `voiceInput`
   *  settings (defaults < global < this). Mainly `lang`, for a worker you
   *  dictate to in another language, and `enabled: false` to make a worker
   *  unaddressable by voice. */
  voiceOverride?: Partial<VoiceInputConfig>;

  /** Pending --resume targeting this lineage from `cwd` started at `at` (epoch ms).
   *  Replaces the legacy ~/.claude/overlord/pending-resumes.json file. Cleared
   *  when consumed in addOrUpdate or invalidated by a fresh PTY spawn. */
  pendingResume?: { cwd: string; at: number };
  currentTask?: Task;
  completionSummaries?: Task[];
  /** @see Session.review — persisted so 'read' survives a restart. */
  review?: SessionReview;
  /** Last seen conversation message; terminal redraws must not clear read state. */
  reviewMessageKey?: string;
  /** Room override: the session is grouped under this folder's room instead of
   *  `cwd`. Display only — spawn, resume and transcripts keep using `cwd`.
   *  Absent = home room. Read it through `sessionRoomCwd()`. */
  roomCwd?: string;
  /** Main folder of the repo when `cwd` is a git worktree — kept so the session
   *  stays in that room after the worktree is deleted. See `homeRoomCwd()`. */
  worktreeBase?: string;
  /** @deprecated Superseded by `review`. Read-only: `readReview()` maps a legacy
   *  `true` to 'read'; every write path drops the field. Never write it again. */
  acknowledged?: boolean;

  /** Presence = archived. Written when the record moves to the archive dir. */
  archive?: {
    archivedAt: string;
    /** ISO time the archived transcript was last viewed or cloned. Absent until
     *  the first open — age then counts from `archivedAt`. */
    lastOpenedAt?: string;
    roomId: string;
    name: string;
    gitBranch?: string;
    pullRequest?: PullRequestSnapshot;
    transcripts: ArchivedTranscript[];
  };
}

/**
 * Runtime-only session wrapper. Holds ephemeral fields (PTY handles, permissions,
 * bridge connection state, pendingQuestion). Never persisted.
 */
export interface LiveSession {
  overlord: OverlordSession;
  pid: number;
  state: WorkerState;
  lastActivity: string;
  lastMessage?: string;
  activityFeed?: ActivityItem[];
  subagents: Subagent[];
  ptyCompactItems?: ActivityItem[];
  ptyCompactBaseline?: number;
  ptyCompactBaselineAt?: number;
  ptyCompactBoundarySeen?: boolean;
  inputTokens?: number;
  /** Context size the agent itself reports (Codex). Absent: the client guesses. */
  contextWindow?: number;
  compactCount?: number;
  isCompacting?: boolean;
  /** The compaction started with the transcript quiet — Claude Code's idle compaction. */
  compactIdle?: boolean;
  ideName?: string;
  needsPermission?: boolean;
  permissionPromptText?: string;
  isLimitPrompt?: boolean;
  unknownCommand?: string;
  permissionApprovedAt?: number;
  permissionMode?: string;
  permissionModeLockedUntil?: number;
  pendingQuestion?: PendingQuestionSet;
  activeMonitors?: ActiveMonitor[];
  jiraKeys?: string[];
  prRefs?: string[];
  prRefsAuthored?: string[];
  branches?: string[];
  skillsUsed?: string[];
  providerSessionId?: string;
  requestSummary?: string;
  isWorker?: boolean;
  staleCount?: number;
  bridgeTty?: string;
  bridgeDead?: boolean;
  ptySessionId?: string;
  ptyInputPendingSince?: number;
  loadedAt?: number;
}

export interface Room {
  id: string;
  name: string;
  cwd: string;
  sessions: Session[];
  gitBranch?: string;
  gitAhead?: number;
  /** Upstream commits not in HEAD, as of the last fetch. */
  gitBehind?: number;
  /** Upstream ref (`origin/main`); null = the branch tracks nothing; absent = unknown. */
  gitUpstream?: string | null;
  /** Tracked files with uncommitted changes. */
  gitDirty?: number;
  /** When the checkout last fetched its remote (ms); absent = never, or unknown. */
  gitFetchedAt?: number;
  pullRequest?: {
    number: number;
    url: string;
    title: string;
    state: string;
    isDraft: boolean;
  };
  gitWarning?: string;  // present when gh/git pr lookup failed
  /** `owner/repo` of the checkout's origin; absent until the PR lookup resolves it. */
  repo?: string;
  description?: string;  // free-form per-room notes; first line renders in header
  hidden?: boolean;  // persisted room-config hidden flag; client union-seeds its local store from it
  pins?: Pin[];  // room-config pinned links
  /** Answers pinned to the room, without their text (`GET /api/views/:id/text`). */
  answers?: RoomAnswerHead[];
}

export interface GlobalSettings {
  disableBackgroundLLM: boolean;
  autoResumeOnRestart: boolean;
  showStickyUserMessage: boolean;
  showRoomTabSessions: boolean;
  jiraBaseUrl?: string;
  jiraProjects?: string;
  jiraEmail?: string;
  /** Token is server-internal; the /api/settings GET response returns the
   *  literal "***" when set or "" when unset (never the raw value). */
  jiraApiToken?: string;
}

/** Resolved metadata for a single Jira issue key. All fields optional — a key
 *  may resolve a summary but not a type/status, or vice-versa. */
export interface JiraIssueMeta {
  title?: string;          // issue summary
  type?: string;           // issuetype.name: "Bug" | "Story" | "Epic" | "Task" | …
  status?: string;         // status.name: "In Progress" | "Done" | …
  statusCategory?: string; // status.statusCategory.key: "new" | "indeterminate" | "done"
}

/** Atlassian Document Format node — passed through raw, rendered client-side. */
export interface AdfNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  content?: AdfNode[];
}

/** On-demand issue detail for the ticket hover card (`GET /api/jira/:key/detail`). */
export interface JiraIssueDetail {
  key: string;
  meta: JiraIssueMeta;
  description?: AdfNode;
  lastComment?: { author?: string; created?: string; body?: AdfNode };
  commentCount: number;
}

/** Resolved metadata for a single `owner/repo#number` PR ref. All fields
 *  optional — the ref renders as a bare chip when `gh` is missing, the repo is
 *  private to another account, or the fetch is still in flight. */
export interface PrRefMeta {
  title?: string;
  /** OPEN | CLOSED | MERGED. */
  state?: string;
  isDraft?: boolean;
  /** Real URL, preserving the originating host (GitHub Enterprise). */
  url?: string;
  /** The PR's head branch — lets a pushed branch fold into its PR's row. */
  headRef?: string;
}

export interface OfficeSnapshot {
  rooms: Room[];
  updatedAt: string;
  bridgePath?: string;
  platform: string;  // process.platform: 'darwin' | 'win32' | 'linux'
  settings: GlobalSettings;
  /** Map of Jira issue key → resolved metadata. Built from jiraTitleCache; only
   *  contains entries the server has successfully resolved. Missing keys → chip
   *  falls back to "Open KEY in JIRA". */
  jiraMeta?: Record<string, JiraIssueMeta>;
  /** Map of `owner/repo#number` → resolved PR metadata, for every ref currently
   *  attached to a session. Missing entries → bare chip, no state pill. */
  prMeta?: Record<string, PrRefMeta>;
}

/** One CI check on a PR's head commit (check run or old-style status). */
export interface PrCheck {
  name: string;
  state: 'passed' | 'failed' | 'running' | 'skipped';
  url?: string;
}

/** A reviewer's latest decision on a PR. */
export interface PrReview {
  user: string;
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED';
  at?: string;
}

/** Something an open PR is waiting on, for the hover card and the PR card line. */
export interface PrBlocker {
  kind: 'draft' | 'conflicts' | 'checks-failed' | 'checks-running' | 'changes-requested' | 'review' | 'behind' | 'blocked' | 'unknown' | 'ready';
  tone: 'bad' | 'warn' | 'good' | 'muted';
  text: string;
}

/** PR hover card payload, `GET /api/pr-detail?ref=owner/repo%23N`. */
export interface PrDetail {
  ref: string;
  url?: string;
  title?: string;
  /** OPEN | CLOSED | MERGED. */
  state?: string;
  isDraft: boolean;
  /** Markdown. */
  body: string;
  author?: string;
  headRef?: string;
  baseRef?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  comments: number;
  updatedAt?: string;
  mergedAt?: string;
  mergedBy?: string;
  closedAt?: string;
  reviews: PrReview[];
  requestedReviewers: string[];
  checks: PrCheck[];
  /** Most blocking first; empty unless the PR is open. */
  waitingOn: PrBlocker[];
}

/** A keyed panel pinned in the session's right column, replaced as a whole by
 *  its producer. Field names follow A2UI 1.0 (surface, component, action). */
export type ViewComponent = 'Markdown' | 'Decisions' | 'Stages' | 'Diff';
export type StageState = 'done' | 'running' | 'paused' | 'open' | 'skipped';
export interface DecisionItem {
  id: string;
  question: string;
  context?: string;
  /** The fact that makes it a question. */
  found?: string;
  /** Empty = an action outside the chat, no buttons (see `where`). `result` =
   *  what choosing the option leads to. */
  options: Array<{ key: string; label: string; result?: string }>;
  /** The producer's recommended option key (`multiple`: keys joined by `,`). */
  pick?: string;
  /** Why it recommends that. */
  pickWhy?: string;
  /** Several options may be chosen and sent together. */
  multiple?: boolean;
  /** Actions: where it is done ("in GitHub"). */
  where?: string;
}
export interface StageItem { name: string; state: StageState }
export type ViewData =
  | { markdown: string }
  /** Unified diff text (`git diff` output). */
  | { diff: string }
  | { items: DecisionItem[] }
  /** `note`: one line under the stages; `link`: what the stages are about. */
  | { items: StageItem[]; note?: string; link?: { label: string; url: string } };
/** An answer pinned to a room: kept in the room config with its whole text. */
export interface RoomAnswer {
  /** `answer-<timestamp digits>`, the same id it has as a session view. */
  surfaceId: string;
  title: string;
  markdown: string;
  /** When it was pinned. */
  updatedAt: number;
  /** The session it came from, and its name then (the session may be gone). */
  fromOverlordId?: string;
  fromName?: string;
}
export type RoomAnswerHead = Omit<RoomAnswer, 'markdown'>;

export interface SessionView {
  /** The key: the same id replaces the view. */
  surfaceId: string;
  component: ViewComponent;
  title: string;
  /** Waits on the user: accent, sorted first. */
  attention?: boolean;
  data: ViewData;
  updatedAt: number;
  /** 'message' = a marker block in the agent's message; 'push' = `ovr view set`. */
  source: 'message' | 'push';
  /** Decisions: item id -> option key the user already sent (`a,c` for several). */
  answered?: Record<string, string>;
  /** A ↻ on the card sends this prompt: the producer's way to be asked for a fresh view. */
  refreshPrompt?: string;
}
