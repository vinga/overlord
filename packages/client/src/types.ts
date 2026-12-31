import type { VoiceInputConfig } from './lib/voiceConfig';

type WorkerState = 'working' | 'waiting' | 'thinking' | 'closed';
type SessionProvider = 'claude' | 'codex' | 'aider' | 'opencode' | 'antigravity';

/** How a new terminal session should be spawned */
type TerminalSpawnMode = 'embedded' | 'bridge' | 'plain' | 'raw' | 'note';

/** 'speech': a `say` call swallowed while agents' voice is muted — shown as text.
 *  'summary': a conversation summary generated aside by the server. */
type ActivityItemKind = 'message' | 'tool' | 'thinking' | 'compact' | 'recap' | 'speech' | 'summary';

interface ActivityItem {
  kind: ActivityItemKind;
  role?: 'user' | 'assistant';  // for kind='message'
  /** kind='speech': true = swallowed or cut off by mute; false = heard aloud. Absent = muted (older items). */
  speechMuted?: boolean;
  content: string;               // message text OR tool description
  toolName?: string;             // for kind='tool'
  oldString?: string;            // for kind='tool' + toolName='Edit' | 'Write' (Write sets '' to mean "new file")
  newString?: string;            // for kind='tool' + toolName='Edit' | 'Write'
  oldStringTruncated?: boolean;  // server cut it at 10k — diff context can't be located
  newStringTruncated?: boolean;
  isRedacted?: boolean;          // for kind='thinking'
  visible?: boolean;             // for kind='thinking': inline one-line narration (Fable/Mythos), shown as text, not collapsed
  contentTruncated?: boolean;    // message text was cut at 32k; full text only in the transcript/pty
  inputJson?: string;            // full tool input as JSON (truncated)
  resultJson?: string;           // tool result content (truncated to 2000 chars)
  isError?: boolean;             // true if tool_result had is_error: true
  toolUseId?: string;            // Bash(run_in_background) only: join key with BackgroundProgress
  durationMs?: number;           // for kind='tool': how long the tool call took
  timestamp?: string;            // ISO timestamp of when this entry occurred
  pending?: boolean;             // optimistic locally-sent message, not yet processed
  compactMeta?: { trigger: string; preTokens: number }; // for kind='compact'
  /** for kind='message', role='user': relayed from a Claude Code teammate with
   *  this teammate_id. `content` is already the unwrapped body. */
  teammateId?: string;
}

interface Subagent {
  agentId: string;
  agentType: string;
  description: string;
  state: WorkerState;
  lastActivity: string;
  activityFeed?: ActivityItem[];
  model?: string;
}

interface PendingQuestionOption {
  label: string;
  description?: string;
  preview?: string;
  /** TUI-appended option ("Type something" / "Chat about this") — answering it
   *  opens a free-text field instead of committing the choice. */
  builtin?: boolean;
  /** The "Type something" row (inline text field in the TUI). A builtin without it
   *  is "Chat about this". */
  freeText?: boolean;
  /** Screen-only, multi-select: checkbox ticked on screen. */
  checked?: boolean;
  /** Screen-only: text already typed into the "Type something" row. */
  value?: string;
}

interface PendingQuestion {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: PendingQuestionOption[];
  /** Screen-only: TUI row under the `❯` caret. A multi-select's unnumbered
   *  "Next"/"Submit" row counts as a row, between "Type something" and "Chat about this". */
  cursor?: number;
}

interface PendingQuestionSet {
  questions: PendingQuestion[];
  /** Absent/'ask' = the AskUserQuestion tool menu. 'system' = a CLI-owned modal (the
   *  resume-from-summary / compaction choice). A system modal has no built-in
   *  "Type something" rows and no review/submit step — don't add either. */
  /** 'agy' = Antigravity's ask_question menu (see server types). */
  kind?: 'ask' | 'system' | 'agy';
  /** Assistant text rendered above the menu in the TUI. Only present on screen-derived
   *  sets — the transcript holds nothing of an unanswered AskUserQuestion turn, so this
   *  is the only copy of that message while the menu is up. */
  preamble?: string;
  /** Screen-only: position of the shown question among the TUI's tabs. The screen
   *  holds one question at a time, so this decides whether answering is the last step. */
  step?: { index: number; count: number };
}

interface ActiveMonitor {
  toolUseId: string;
  target: string;          // Monitor description when the harness form; shell/task id otherwise
  startedAt?: string;
  until?: string;
  taskId?: string;         // harness task id (join key with the <task-id> of its notifications)
  expiresAt?: number;      // epoch ms the harness expires the watch
  lastEvent?: string;      // newest <event> payload delivered
  lastEventAt?: string;
}

/** A `Bash(run_in_background: true)` command still running — the session is idle
 *  on purpose, waiting for the harness re-invoke when it exits. */
export interface BackgroundTask {
  toolUseId: string;
  taskId: string;
  description?: string;
  command?: string;
  startedAt?: string;
  outputFile?: string;
  lastOutputAt?: number;
}

/** One `::progress id=…::` row (server: progressParser). */
export interface ProgressRow {
  id: string;
  label?: string;
  step?: number;
  max?: number;
  pct?: number;
  state?: string;
  message: string;
  at: number;
  final?: 'done' | 'fail' | 'stopped';
}

export type BackgroundProgressStatus = 'running' | 'done' | 'failed' | 'stopped';

/** Progress card for a background Bash command (server: progressStore). */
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
  source?: 'output' | 'push';     // 'push': POSTed by ovr-watch (any provider); dock + history only
}

export type ProgressHistoryEntry =
  | { t: 'meta'; toolUseId: string; taskId: string; description?: string; startedAt?: string }
  | { t: 'line'; at: number; text: string; row?: ProgressRow }
  | { t: 'end'; at: number; status: BackgroundProgressStatus };

interface Task {
  taskId: string;
  sessionId: string;
  sessionName?: string;   // display name of the session at task creation time
  title?: string;
  summary?: string;
  state: 'active' | 'done';
  createdAt: string;
  completedAt?: string;
  accepted?: boolean;
  kind?: 'task' | 'plan'; // undefined = 'task'
  planContent?: string;   // full plan markdown (kind='plan')
  planToolUseId?: string; // dedup key from ExitPlanMode tool_use.id
  planStatus?: 'approved' | 'rejected' | 'pending'; // only for kind='plan'
}

/**
 * Avatar glyphs a worker can wear. Mirrors `WORKER_ICONS` in
 * `packages/server/src/types.ts` — the two lists must stay identical (the server
 * validates spawn/PUT against its copy). Guarded by the drift test in
 * `packages/server/src/session/__tests__/spawnIcon.test.ts`.
 */
export const WORKER_ICONS = ['user', 'ticket', 'story', 'bug', 'task', 'investigate', 'notes', 'done', 'btw', 'docs', 'config', 'teach', 'release', 'dashboard'] as const;

/** Avatar glyph for a worker. undefined = 'user' (default person glyph). */
export type WorkerIcon = typeof WORKER_ICONS[number];

/** User-set review marker. There is deliberately no 'done'. */
export type SessionReview = 'read';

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

export interface SessionWorktree {
  path: string;
  /** Folder name. */
  name: string;
  /** Checked-out branch, or a short hash when detached. */
  branch?: string;
}

interface Session {
  sessionId: string;
  overlordId?: string;       // stable identity across /clear and compaction
  sessionHistory?: Array<{ sessionId: string; attachedAt: number }>;  // all Claude UUIDs ever attached
  provider?: SessionProvider;
  /** Explicit Claude billing selected for this session; absent on older sessions. */
  claudeAuthMode?: 'subscription' | 'api';
  providerSessionId?: string;
  slug?: string;
  proposedName?: string;
  pid: number;
  startedAt: number;      // ms epoch
  cwd: string;
  state: WorkerState;
  lastActivity: string;   // ISO timestamp
  lastMessage?: string;   // last assistant message, max 300 chars
  activityFeed?: ActivityItem[];
  feedTruncated?: boolean;
  /** Lite snapshot only (phone): index of `activityFeed[0]` in the full feed. */
  feedOffset?: number;
  /** Lite snapshot only: background task, monitor or wakeup in flight — the
   *  lists themselves are not sent. */
  liteBackground?: boolean;
  /** Status-only update for an off-screen starred conversation. */
  liteStatus?: 'question' | 'permission' | 'working' | 'background' | 'unread' | 'idle' | 'closed';
  /** Lite snapshot only: what that background work is, e.g. "Watch the deploy +1". */
  liteBackgroundLabel?: string;
  /** Per-session voice-control override, merged over the global voiceInput. */
  voiceOverride?: Partial<VoiceInputConfig>;
  /** True when this session has any activity at all. Sent for EVERY session;
   *  `activityFeed` is sent only for the focused one, so cards that used to test
   *  `activityFeed.length > 0` must use this instead. */
  hasActivity?: boolean;
  ideName?: string;
  color: string;          // e.g. "hsl(120, 65%, 55%)"
  icon?: WorkerIcon;      // avatar glyph; undefined = 'user'
  /** Desk card size in room grid cells (w 1–3, h 1–4). Unset = 1×1. */
  deskSpan?: DeskSpan;
  /** Group (tag) the session is filed under in the side room list. Unset = ungrouped. */
  group?: string;
  /** Starred by the user: also listed in the virtual "Starred" room. Unset = not starred. */
  starred?: boolean;
  /** Close / archive asked for while it was working: runs once it stops working. */
  pendingStop?: { action: 'close' | 'archive'; at: number };
  subagents: Subagent[];
  model?: string;
  inputTokens?: number;
  /** Context size the agent itself reports (Codex). Absent: the client guesses. */
  contextWindow?: number;
  compactCount?: number;
  isCompacting?: boolean;
  /** The compaction started with the transcript quiet — Claude Code's idle compaction. */
  compactIdle?: boolean;
  resumedFrom?: string;
  sessionType?: 'embedded' | 'bridge' | 'plain' | 'ide' | 'raw' | 'note';
  /** teammate_id of the Claude Code lead driving this session — set when its first
   *  user turn is a `<teammate-message>` hand-off. Derived, never persisted. */
  teammateId?: string;
  /** This session's own name in its Claude Code team (e.g. "impl-2840"). */
  teammateName?: string;
  /** sessionId of the team's lead — resolve its display name client-side. */
  teamLeadSessionId?: string;
  /** True when sessionType==='embedded' and the server has a live PTY for this ovrId. */
  ptyAlive?: boolean;
  bridgeTty?: string;         // e.g. "/dev/ttys003" — TTY of the Terminal.app tab (macOS only)
  historyOnly?: boolean;      // revived raw-shell session (disk log only, no live PTY)
  bridgeDead?: boolean;       // output pipe exhausted retries — terminal feed is gone
  needsPermission?: boolean;
  permissionPromptText?: string;
  isLimitPrompt?: boolean;
  /** Slash command Claude Code rejected ("Unknown command: /x"); transient, screen-derived. */
  unknownCommand?: string;
  permissionMode?: string;
  pendingQuestion?: PendingQuestionSet;
  /** The question is in the transcript but the live screen shows no menu — the TUI
   *  already moved on, so render it read-only rather than clickable. */
  questionStale?: boolean;
  activeMonitors?: ActiveMonitor[];
  scheduledWakeupAt?: number;  // epoch ms a pending ScheduleWakeup fires; present ⇒ show "scheduled" instead of "waiting"
  scheduledWakeupSetAt?: number;  // epoch ms the ScheduleWakeup call was made; the badge shows elapsed since this
  scheduledWakeupReason?: string;  // why it's sleeping (the ScheduleWakeup `reason`)
  backgroundTasks?: BackgroundTask[];  // in-flight background Bash commands; present ⇒ show "running" instead of "waiting"
  backgroundProgress?: BackgroundProgress[];  // progress cards; finished ones only on the focused session
  jiraKeys?: string[];
  /** `owner/repo#number` refs for PRs this session touched — autodetected from PR
   *  URLs in the transcript and/or pinned via the `+` on a PR link in the feed. */
  prRefs?: string[];
  /** The prRefs this session opened itself (`gh pr create`). */
  prRefsAuthored?: string[];
  /** A title/summary running aside in the server's hidden worker, or the last one failed. */
  sideTask?: { kind: 'title' | 'summary'; state: 'running' | 'failed'; error?: string };
  /** The newest summary generated aside (Q&A "Summary" tab). */
  lastSummary?: { content: string; timestamp: string };
  /** Summary history, newest first. Sent only for the focused session. */
  summaryHistory?: { content: string; timestamp: string }[];
  /** Branches this session pushed, as `owner/repo:branch`. */
  branches?: string[];
  /** Git worktrees this session created that still exist, last used first. */
  worktrees?: SessionWorktree[];
  skillsUsed?: string[];         // skill/command names invoked in this session, accumulated server-side
  /** User-set review marker. 'read' silences the pulsing WAITING bubble and
   *  auto-clears on the next turn. */
  review?: SessionReview;
  /** Folder of the room the session is shown in, when it was moved out of its
   *  own `cwd` room. The process still runs in `cwd`. Absent = home room. */
  roomCwd?: string;
  /** Its home room when that is not `cwd` (it runs in a worktree of that repo). */
  homeRoomCwd?: string;
  /** Metadata only — the plan `body` is fetched on demand via GET /api/artifacts/:artifactId. */
  latestPlan?: { artifactId: string; title: string; status: string; claudePlanToolUseId?: string; updatedAt: string; };
  lastUserMessageTs?: string;     // newest user-message ts from untrimmed feed; confirms optimistic echoes past the tail
  /** Who wrote the newest message; `lastUserText`: your newest message (300 chars). */
  lastSpeaker?: 'user' | 'agent';
  lastUserText?: string;
  /** The agent's newest message for the list's hover card: head (150) + … + tail (500). */
  lastAgentText?: string;
  intent?: string;                // rolling Haiku-generated summary of what the session is doing
  isWorker?: boolean;
  ptyInputPendingSince?: number;  // ms epoch when pending terminal input started; cleared on Enter
  isArchived?: boolean;           // synthetic flag: session was archived and is being viewed read-only
  archivedAt?: string;            // ISO timestamp of archival (only when isArchived)
  archivedGitBranch?: string;     // snapshot of branch at archive time
  archivedPullRequest?: { number: number; url: string; title: string; state: string; isDraft: boolean };
  /** Pinned links, from the OverlordSession record. */
  pins?: Pin[];
  /** Views pinned in the right column. */
  views?: SessionView[];
  /** How many things in the views wait on the user (server-derived). Absent = none. */
  viewAttention?: number;
}

interface Room {
  id: string;
  name: string;           // basename of cwd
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
  gitWarning?: string;
  /** `owner/repo` of the checkout's origin; absent until the server resolves it. */
  repo?: string;
  description?: string;
  hidden?: boolean;       // server-persisted hidden flag (room config)
  /** Lite snapshot only (phone): how many closed sessions the room has. The
   *  sessions themselves are fetched from `/api/lite/inactive`. */
  inactiveCount?: number;
  pins?: Pin[];           // room-config pinned links
  /** Answers pinned to the room, without their text. */
  answers?: RoomAnswerHead[];
}

interface ArchiveEntry {
  sessionId: string;
  roomId: string;
  cwd: string;
  name: string;
  archivedAt: string;       // ISO
  /** ISO — last time the archived transcript was viewed or cloned. Absent = never since archiving. */
  lastOpenedAt?: string;
  pid: number;
  provider?: SessionProvider;
  providerSessionId?: string;
  sessionType?: Session['sessionType'];
  startedAt?: number;
  color?: string;
  gitBranch?: string;
  pullRequest?: {
    number: number;
    url: string;
    title: string;
    state: string;
    isDraft: boolean;
  };
  lastMessage?: string;
  lastActivity?: string;
  model?: string;
  intent?: string;
  notes?: string;
}

interface GlobalSettings {
  disableBackgroundLLM: boolean;
  autoResumeOnRestart: boolean;
  /** Sessions survive a server restart (PTY host). Takes effect on the next start. */
  persistentPtys?: boolean;
  /** Share CLAUDE.md and .claude/skills with Codex and Antigravity. Absent ⇒ on. */
  sharedAgentConfig?: boolean;
  /** Worktree sessions are shown in the room of the repo's main folder. Absent ⇒ on. */
  groupWorktrees?: boolean;
  /** Absent in settings.json written before this existed — read as `!== false`. */
  showStickyUserMessage: boolean;
  /** Session dots in room tab chips. Absent ⇒ on; read as `!== false`. */
  showRoomTabSessions?: boolean;
  /** Agents' `say` is muted: the text goes to the conversation instead. Absent ⇒ off. */
  agentSpeechMuted?: boolean;
  jiraBaseUrl?: string;
  jiraProjects?: string;
  jiraEmail?: string;
  /** Masked from the server: "" when unset, "***" when set. */
  jiraApiToken?: string;
  /** Room order shared by every device. Absent until a loopback client seeds
   *  it; see `lib/syncedLayoutStore.ts`. */
  roomsListOrder?: string[];
  /** Session order per room slug, shared the same way. */
  roomSessionOrder?: Record<string, string[]>;
  /** Hands-free voice control. Absent keys read as VOICE_DEFAULTS; see
   *  `lib/voiceConfig.ts`. */
  voiceInput?: Partial<VoiceInputConfig>;
  /** Lazy MCP stand-in for spawned sessions; partial, see LazyMcpSettings. */
  lazyMcp?: LazyMcpStored;
  /** Default provider for new sessions (quick spawn, spawn dialog). Absent ⇒ claude. */
  defaultProvider?: 'claude' | 'codex' | 'opencode' | 'antigravity';
  /** Default mode for new claude sessions. Absent ⇒ embedded; non-claude is always embedded. */
  defaultMode?: 'embedded' | 'bridge' | 'plain';
  /** Title new sessions from the first words of the first message. Absent ⇒ off. */
  autoTitle?: boolean;
  /** How many words (1–20). Absent ⇒ 6. */
  autoTitleWords?: number;
}

export type LazyMcpBrowser = 'shared' | 'isolated' | 'none';

/** Stored partial of the server's LazyMcpConfig (pty/lazyMcpConfig.ts). A PATCH
 *  merges per server; null removes a custom server. */
export interface LazyMcpStored {
  enabled?: boolean;
  servers?: Record<string, {
    enabled?: boolean;
    command?: string;
    args?: string[];
    browser?: LazyMcpBrowser;
    sharedBrowser?: { port?: number; userDataDir?: string; chromePath?: string };
  } | null>;
}

/** Resolved metadata for a single Jira issue key. All fields optional. */
export interface JiraIssueMeta {
  title?: string;          // issue summary
  type?: string;           // issuetype.name: "Bug" | "Story" | "Epic" | "Task" | …
  status?: string;         // status.name: "In Progress" | "Done" | …
  statusCategory?: string; // status.statusCategory.key: "new" | "indeterminate" | "done"
}

/** Atlassian Document Format node, as Jira returns it. */
export interface AdfNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  content?: AdfNode[];
}

/** `GET /api/jira/:key/detail` — the ticket hover card. */
export interface JiraIssueDetail {
  key: string;
  meta: JiraIssueMeta;
  description?: AdfNode;
  lastComment?: { author?: string; created?: string; body?: AdfNode };
  commentCount: number;
}

/** Resolved metadata for one `owner/repo#number` ref. All fields optional — the
 *  chip degrades to a bare ref when `gh` can't resolve it. */
export interface PrRefMeta {
  title?: string;
  state?: string;    // OPEN | CLOSED | MERGED
  isDraft?: boolean;
  url?: string;      // real URL, preserving a GitHub Enterprise host
  headRef?: string;  // the PR's head branch
}

interface OfficeSnapshot {
  rooms: Room[];
  updatedAt: string;
  bridgePath?: string;
  platform: string;  // 'darwin' | 'win32' | 'linux'
  settings: GlobalSettings;
  /** Map of Jira key → resolved metadata. Server fills it from jiraTitleCache
   *  when credentials are configured; absent or empty otherwise. */
  jiraMeta?: Record<string, JiraIssueMeta>;
  /** Map of `owner/repo#number` → resolved PR metadata for every ref attached to
   *  a session. Missing entries → bare chip with no title or state pill. */
  prMeta?: Record<string, PrRefMeta>;
}

// Terminal message types (server → client)
interface TerminalOutputMessage {
  type: 'terminal:output';
  sessionId: string;
  data: string; // base64-encoded
}

interface TerminalSpawnedMessage {
  type: 'terminal:spawned';
  sessionId: string;
  pid: number;
}

interface TerminalExitMessage {
  type: 'terminal:exit';
  sessionId: string;
  code: number;
}

interface TerminalErrorMessage {
  type: 'terminal:error';
  sessionId: string;
  message: string;
  /** `provider-missing`: the provider's CLI is not installed; no session was created. */
  code?: 'provider-missing';
  provider?: SessionProvider;
  cwd?: string;
  name?: string;
}

interface TerminalLinkedMessage {
  type: 'terminal:linked';
  ovrId: string;           // stable overlord session ID (persists across /clear, compaction)
  ptySessionId: string;
  claudeSessionId: string;
  replay?: boolean;
}

interface TerminalClearMessage {
  type: 'terminal:clear';
  sessionId: string;
}

interface TerminalHistoryDumpMessage {
  type: 'terminal:history-dump';
  sessionId: string;
  data: string; // base64-encoded raw output + banner
}

type TerminalMessage =
  | TerminalOutputMessage
  | TerminalSpawnedMessage
  | TerminalExitMessage
  | TerminalErrorMessage
  | TerminalLinkedMessage
  | TerminalClearMessage
  | TerminalHistoryDumpMessage;

// Typed snapshot message (server → client)
interface SnapshotMessage {
  type: 'snapshot';
  rooms: Room[];
  updatedAt: string;
}

// Client → server messages
interface TerminalSpawnRequest {
  type: 'terminal:spawn';
  cwd: string;
  cols: number;
  rows: number;
  name?: string;
  provider?: SessionProvider;
  /** Claude only: `--model` alias or full name. */
  model?: string;
  /** Title the session from the first N words of its first message. */
  autoTitleWords?: number;
  /** Same, with the count saved in the global settings (phone). */
  autoTitle?: true;
}

interface TerminalInputRequest {
  type: 'terminal:input';
  sessionId: string;
  data: string;
}

interface TerminalInjectRequest {
  type: 'terminal:inject';
  sessionId: string;
  text: string;
}

interface TerminalResizeRequest {
  type: 'terminal:resize';
  sessionId: string;
  cols: number;
  rows: number;
}

// Log event types (server → client)
type LogEventType =
  | 'session:created'
  | 'session:removed'
  | 'session:replaced'
  | 'session:state'
  | 'session:resumed'
  | 'session:killed'
  | 'pty:started'
  | 'pty:linked'
  | 'clear:detected'
  | 'info';

interface LogEntry {
  id: number;
  timestamp: string; // ISO
  event: LogEventType;
  sessionId?: string;
  sessionName?: string;
  detail: string;
  extra?: string;
}

interface LogHistoryMessage {
  type: 'log:history';
  entries: LogEntry[];
}

interface LogEntryMessage {
  type: 'log:entry';
  entry: LogEntry;
}

type ArtifactStatus = 'draft' | 'active' | 'done' | 'archived';
type ArtifactSource = 'claude' | 'user';
type ArtifactKind = 'plan' | 'summary' | 'compact';

interface Artifact {
  artifactId: string;
  kind: ArtifactKind;
  overlordId: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  title: string;
  status: ArtifactStatus;
  source: ArtifactSource;
  claudePlanToolUseId?: string;
  body: string;
}

interface ArtifactChangedEvent {
  type: 'artifact:changed';
  artifactId: string;
  kind: ArtifactKind;
  overlordId: string;
  cwd: string;
  op: 'create' | 'update' | 'delete';
}

const SESSION_PROVIDERS: SessionProvider[] = ['claude', 'codex', 'aider', 'opencode', 'antigravity'];
const SPAWNABLE_SESSION_PROVIDERS: SessionProvider[] = ['claude', 'opencode', 'codex', 'antigravity'];

/** Desk card size in room grid cells. */
interface DeskSpan { w: number; h: number }

export type {
  DeskSpan,
  WorkerState,
  SessionProvider,
  ActivityItemKind,
  ActivityItem,
  Subagent,
  Task,
  Session,
  PendingQuestion,
  PendingQuestionSet,
  PendingQuestionOption,
  ActiveMonitor,
  Room,
  ArchiveEntry,
  GlobalSettings,
  OfficeSnapshot,
  TerminalMessage,
  TerminalLinkedMessage,
  TerminalClearMessage,
  TerminalSpawnMode,
  SnapshotMessage,
  TerminalSpawnRequest,
  TerminalInputRequest,
  TerminalInjectRequest,
  TerminalResizeRequest,
  LogEventType,
  LogEntry,
  LogHistoryMessage,
  LogEntryMessage,
  Artifact,
  ArtifactKind,
  ArtifactStatus,
  ArtifactSource,
  ArtifactChangedEvent,
  SESSION_PROVIDERS,
  SPAWNABLE_SESSION_PROVIDERS,
};

// ── Session type helpers ──────────────────────────────────

type LaunchCategory = 'pty' | 'bridge' | 'ide' | 'terminal' | 'shell' | 'note';

interface LaunchInfo {
  category: LaunchCategory;
  /** Display name shown in the badge pill */
  name: string;
}

function getLaunchInfo(
  session: { sessionType?: Session['sessionType']; ideName?: string },
  isPtyActive?: boolean,
): LaunchInfo {
  // Shorten "IntelliJ IDEA" → "IntelliJ", "PyCharm Professional" → "PyCharm", etc.
  const shortIde = (raw: string) =>
    raw.replace(/\s+(IDEA|Community|Ultimate|Professional|Enterprise|Educational|CE)\b.*/, '').trim();

  if (session.sessionType === 'raw') {
    return { category: 'shell', name: 'Shell' };
  }
  if (session.sessionType === 'note') {
    return { category: 'note', name: 'Notepad' };
  }
  if (session.sessionType === 'bridge') {
    const ideLabel = session.ideName ? shortIde(session.ideName) : undefined;
    return { category: 'bridge', name: ideLabel ?? 'Bridge' };
  }
  // Only show "Overlord" if the session was actually spawned by Overlord.
  // isPtyActive alone is not enough — an IDE/terminal session can have a PTY
  // attached without being Overlord-originated.
  if (session.sessionType === 'embedded' || (isPtyActive && !session.sessionType)) {
    return { category: 'pty', name: 'Overlord' };
  }
  if (session.sessionType === 'ide' || session.ideName) {
    const rawName = session.ideName ?? 'IDE';
    return { category: 'ide', name: shortIde(rawName) };
  }
  return { category: 'terminal', name: session.ideName ? `Terminal / ${shortIde(session.ideName)}` : 'Terminal' };
}

export { getLaunchInfo };
export type { LaunchCategory, LaunchInfo };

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
  found?: string;
  /** Empty = an action outside the chat. */
  options: Array<{ key: string; label: string; result?: string }>;
  /** Recommended key (`multiple`: keys joined by `,`). */
  pick?: string;
  pickWhy?: string;
  multiple?: boolean;
  where?: string;
}
export interface StageItem { name: string; state: StageState }
/** An answer pinned to a room; its text is read on open (`GET /api/views/:id/text`). */
export interface RoomAnswerHead {
  surfaceId: string;
  title: string;
  /** When it was pinned. */
  updatedAt: number;
  /** The session it came from, and its name when it was pinned. */
  fromOverlordId?: string;
  fromName?: string;
}

export interface SessionView {
  surfaceId: string;
  component: ViewComponent;
  title: string;
  attention?: boolean;
  data: { markdown?: string; diff?: string; items?: unknown[]; note?: string; link?: { label: string; url: string } };
  updatedAt: number;
  source: 'message' | 'push';
  /** Item id -> option key sent (`a,c` for several). */
  answered?: Record<string, string>;
  refreshPrompt?: string;
}
