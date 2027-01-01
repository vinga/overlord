# Overlord — Architecture Overview

## System diagram

```
┌──────────────────────── FILESYSTEM (sources of truth) ────────────────────────┐
│                                                                               │
│  Claude CLI                     Overlord                                      │
│  ───────────                    ────────                                      │
│  ~/.claude/                     ~/.claude/overlord/                           │
│   projects/{slug}/               overlord-sessions/{ovrId}.json               │
│     {sid}.jsonl  (transcript)      (active — one OverlordSession per ovrId)   │
│     {sid}/agent-*.jsonl          overlord-sessions-archive/{ovrId}.json       │
│   sessions/{pid}.json              (archived — same shape, moved on archive)  │
│                                  archive/{slug}/{ovrId}/{sid}.jsonl           │
│                                    (transcript copies, one per lineage entry) │
│                                  known-sessions.json  (stateManager cache)    │
│                                  deleted-sessions.json                        │
│                                  pending-resumes.json                         │
│                                  .migration-v2-done   (one-shot marker)       │
│                                  .legacy-backup/{stamp}/                      │
│                                    (intent-summaries, rooms/, tasks/,         │
│                                     notes.json, archive/index.json — frozen)  │
└───────────────────────────────────────────────────────────────────────────────┘
           ▲                                ▲
    chokidar watch                  SessionStore R/W
           │                                │
┌──────────┼────────────────────────────────┼───────────────────────────────────┐
│          │   SERVER PROCESS (Node)        │                                   │
│  ┌───────┴──────┐      ┌──────────────────┴──────────────────┐                │
│  │ SessionWatch │──┐   │ SessionStore                        │                │
│  │ (pid .json)  │  │   │  active:   Map<ovrId, OverlordSes>  │                │
│  └──────────────┘  │   │  archived: Map<ovrId, OverlordSes>  │                │
│  ┌──────────────┐  │   │  sidIndex: Map<sid,   ovrId>        │                │
│  │TranscriptWat.│──┤   │  atomic tmp+rename, debounced flush │                │
│  │ (jsonl tail) │  │   │  per-overlord Promise chain         │                │
│  └──────────────┘  │   └──┬─────────────────────────────────┬┘                │
│  ┌──────────────┐  │      │ upsertActive / patch /          │                 │
│  │ ProcessCheck │──┤      │ getByOverlordId / getBySessionId│                 │
│  │  (PID poll)  │  │      │ attachSession (lineage append)  │                 │
│  └──────────────┘  │      │ archive / unarchive (file move) │                 │
│                    │      │ ensureFromLive / removeBySessionId                │
│                    │      │                                 │                 │
│                    │      ├─── intentSummary.ts  (Haiku intent per ovrId)     │
│                    │      ├─── taskStorage.ts    (plan/current/summaries)     │
│                    │      ├─── archiveManager.ts (copies transcripts, archive)│
│                    │      └─── apiRoutes.ts      (/api/notes, /api/archive)   │
│                    ▼                                                          │
│          ┌──────────────────────┐                                             │
│          │    StateManager      │  sessions: Map<sid, Session>  (runtime)     │
│          │  (central in-memory) │  ensureFromLive ──► SessionStore            │
│          └──────────┬───────────┘  getSnapshot: LiveSession ⊕ OverlordSession │
│                     │                                                         │
│                     │ onChange → getSnapshot() ──────────► broadcast          │
│                     │                                                         │
│  ┌──────────────────┼─────────────────┐                                       │
│  │  PTY subsystem   │   Bridge        │     AI subsystem                      │
│  │  ptyManager      │   bridgeManager │     aiClassifier, IntentSummarizer    │
│  │  injectScheduler │   pipeInjector  │     runClaudeQuery (Haiku)            │
│  └──────────────────┴─────────────────┘                                       │
│                     │                                                         │
└─────────────────────┼─────────────────────────────────────────────────────────┘
                      │ WebSocket (OfficeSnapshot)
                      ▼
┌─────────────────────────────────────── CLIENT (React) ────────────────────────┐
│  useOfficeData  ──►  Office / Room / Worker / DetailPanel / BrainTab          │
│  Room groups sessions by cwd.                                                 │
│  Worker = one Session bubble.  Subagents = smaller dots near their parent.    │
│  DetailPanel = chat UI, activity feed, embedded terminal (via useTerminal).   │
│  Archive list in Room shows intent (italic), lastMessage, notes (amber).      │
└───────────────────────────────────────────────────────────────────────────────┘
```

## Entity model

```
OverlordSession (persisted — one file per overlordId)
 ├── overlordId, cwd, startedAt, color, proposedName
 ├── provider, sessionType, model, slug
 ├── lineage                    ← atomic: currentSessionId + history[]
 │     currentSessionId
 │     history[]: { sessionId, attachedAt, transcriptPath?, reason? }
 │       reason = initial | clear | compact | resume
 ├── intent, intentTurnCount, intentUpdatedAt
 ├── notes
 ├── currentTask, planTasks[], completionSummaries[]
 ├── completionHint ('done'?), acknowledged
 ├── lastMessage, lastActivity
 └── archive?                   ← presence = archived
       archivedAt, roomId, name
       gitBranch?, pullRequest?
       transcripts[]: { sessionId, path }   (one per lineage entry)

LiveSession (runtime only — never persisted)
  pid, state (working|thinking|waiting|closed)
  activityFeed[], subagents[], ptyCompactItems[]
  inputTokens, compactCount, isCompacting
  permissionMode, needsPermission, pendingQuestion
  bridgeTty, bridgeDead, ptySessionId, ptyInputPendingSince
  loadedAt, staleCount, isWorker

Session (broadcast wire type) = LiveSession ⊕ durable fields from OverlordSession
  Composed at StateManager.getSnapshot() time — one row per current sessionId.

Task  (lives inline on OverlordSession, not its own file)
  taskId, sessionId, state (active|done), kind (task|plan), title, summary
  planContent, planToolUseId, planStatus, accepted, createdAt, completedAt

Room (derived)  { id, name, cwd, sessions[], gitBranch?, pullRequest? }
  Built from StateManager.getSnapshot() by grouping sessions by cwd.

Subagent  { agentId, agentType, description, state, lastActivity, activityFeed[] }
  Transcript-derived (agent-*.jsonl); surfaced as smaller worker dots.

ActivityItem  kind = message | tool | thinking | compact
  Transcript-derived; rendered in DetailPanel and activityFeed.
```

## Identity & lineage

```
overlordId  = stable Overlord-owned identity (never changes)
sessionId   = Claude Code UUID (changes on /clear, /compact, --resume)

One overlordId can own many sessionIds over its lifetime. sidIndex maps any
sessionId the server has seen to the owning overlordId, so callers that only
know a Claude UUID can always find the durable record.

            ┌─────────────────────────── OverlordSession ovr-abc ────────┐
            │ lineage.history:                                           │
/clear      │   { sid-1, t=1000, reason='initial'  }                     │
/compact    │   { sid-2, t=1500, reason='clear'    }                     │
--resume    │   { sid-3, t=2100, reason='compact'  }                     │
            │   { sid-4, t=2800, reason='resume'   }  ← currentSessionId │
            └────────────────────────────────────────────────────────────┘
              sidIndex: sid-1 → ovr-abc
                        sid-2 → ovr-abc
                        sid-3 → ovr-abc
                        sid-4 → ovr-abc
```

## Session lifecycle

```
spawn/detect ──► sessionWatcher → addOrUpdate() ──► StateManager
                                           │                │
                                           │                └─ ensureFromLive
                                           ▼                     │
                                   transcriptWatcher polls       ▼
                                           │              SessionStore
                  ┌────────────────────────┼──────────────────────┐
                  ▼                        ▼                      ▼
              intent refresh          task/plan events       permission events
        (IntentSummarizer.patch  (taskStorage.patch    (LiveSession flags only —
         BySessionId)             BySessionId)          not persisted)
                  │                        │
                  └── all durable writes resolve sessionId → overlordId,
                      then land on the OverlordSession record.

/clear or /compact detected:
  StateManager.transferSessionState(oldSid, newSid, reason)
    └─► sessionStore.attachSession(ovrId, { sessionId: newSid, reason })
          appends to lineage.history, swaps currentSessionId, updates sidIndex

archive:
  archiveManager.archive()
    ├─► copies each lineage-history transcript → archive/{slug}/{ovrId}/{sid}.jsonl
    └─► sessionStore.archive(ovrId, snapshot)
          moves overlord-sessions/{ovrId}.json → overlord-sessions-archive/{ovrId}.json
          sets archive block with transcripts[]

unarchive:
  sessionStore.unarchive(ovrId)  — inverse move, clears archive block
  archived transcript files deleted from archive/{slug}/{ovrId}/

delete:
  deleteSession(sid) ─► kill pid, rm files, stateManager.remove(),
                        sessionStore.removeBySessionId(sid)
                          resolves sid → ovrId, deletes file, clears indexes
```

## Notes

- **SessionStore** is the sole durable-writer for per-overlord state. Atomic
  tmp+rename, debounced flush, per-overlord Promise chain for serial writes.
- **Archived records** live in a separate directory so `listActive()` /
  `listArchived()` are O(Map) lookups without filtering.
- **StateManager** remains the in-memory hub for runtime fields and broadcast.
  `known-sessions.json` is still written as a startup-hydration cache
  (a Phase-3-leftover dual-write, not on the SessionStore write path).
- **Migration** was a one-shot on first boot (marker `.migration-v2-done`);
  the module itself and its test were removed in Phase 4. Legacy files are
  preserved under `.legacy-backup/{stamp}/` for rollback.
- **Session matching** uses name markers, PID, and sessionId — **never CWD**
  (see CLAUDE.md).
- **/clear detection** uses only PID-based mechanisms (live file changes,
  stale transcript poll, startup PID compare, UI-injected clears).

## Notes from agents

`bin/ovr note show|add|edit [--level room|session]` → `GET|POST /api/note` (`api/agentNoteRoutes.ts`),
default level **room**. It is the same text the Notes view edits: the room config's `description`,
or `OverlordSession.notes`. `add` appends on the server, so two sessions of a room do not overwrite
each other. `edit --old --new` is an exact find-and-replace that must match once. There is no
whole-text replace on purpose: an edit that would empty the notes, or remove more than half of notes
of 400+ characters, is refused. Every write first copies the old text to
`~/.claude/overlord/note-backups/<room-…|session-…>/<time>.md` (never pruned; no backup, no write).
Max 90 KB. Open editors reload every 4 s while they hold
no unsaved text (`client/src/hooks/useNotesRefresh.ts`).

## Background progress

Zero-token progress for `Bash(run_in_background)` commands, rendered as cards
in the chat feed under the launching tool call.

```
transcriptReader ─► backgroundTasks (outputFile) + <task-notification> <status>
        │
stateManager.refreshTranscript (3s poll) ─► progressStore.syncSession
        │   stat outputFile → read appended bytes (≤64KB) → progressParser
        │   append ~/.claude/overlord/progress/<sessionId>/<toolUseId>.jsonl
        ▼
Session.backgroundProgress ─► ProgressCard (feed) + the "Background" view + BackgroundTasksPill
GET /api/sessions/:sid/progress[/:toolUseId] ─► persisted cards / full history
```

- Marker: `::progress id=… label="…" step=N/M state=… [done|fail|stopped]:: msg`.
  One row per `id`; other lines are plain text. Writer: `bin/ovr-watch`.
- No timer of its own; reads are mtime-gated and incremental. Persisted lines
  cap at 500 per task (markers always kept). Files are never auto-deleted.
- A card ends on a notification, or when its task leaves the live list during
  this process. Reloaded running cards wait for either, up to 6h.
- Unfocused sessions carry only running cards (worker pill); the focused one
  carries all, plus a REST fetch for persisted cards.
- Where it shows: inline in the feed at the launching tool call, and as the built-in
  **Background** card of the session's Views (see [Views](#views)) — running cards, quiet
  services, a folded "Finished · N" with "Clear all". The dock above the composer
  (`ProgressDock`) is left only where there is no context column: presenting and the
  legacy grid. Both draw the same `ProgressList` from `useDockLists`.

### Push path (Codex, any process) and default agent rules

Codex writes no background output file and sends no completion notification,
so `ovr-watch` also POSTs each marker:

```
ovr-watch (OVERLORD_PTY_ID from the spawn env) ─POST /api/progress─► progressStore.ingestPushed
   card key push:<watchId>; ends when every row is final, or stale (no line for
   max(120s, 2×gap+60s)) → stopped
progressNotify.flushProgressNotifications (3s poll) ─► one "[ovr-watch] …" line
   injected into the session when idle (OVERLORD_PROGRESS_NOTIFY; default codex only)
```

Push cards have no tool call in the feed: they live in the Background view while running
and for 10 minutes after, then in history (`GET /api/sessions/:sid/progress`).

Default rules for every new session come from `GET /api/agent-instructions`
(stored in `~/.claude/overlord/agent-instructions.md`, edit with `PUT`):
Claude Code pulls them through a `SessionStart` hook (`bin/agent-instructions-hook`,
installed by `bin/install-agent-defaults --apply`); Codex reads the managed
block Overlord keeps in `~/.codex/AGENTS.md` (synced on boot and on every PUT).

## Pins

Links (ticket, PR, branch, any URL) pinned to a session or a room. Room pins show in
the room panel (`PinBar`). Session pins share one header bar with the session's
detected tickets and PRs (`ActiveTicket` + `WorkBar` in `DetailPanel`).

**Pins are the hand-picked half of a session's tickets and PRs.** Ticket pins lead
`jiraKeys` and PR pins lead `prRefs` (`pinnedJiraKeys` / `pinnedPrRefs` feed
`mergeJiraKeys` / `mergePrRefs` as the pinned list), so a pinned ticket reaches the
office card, search and the Jira fetch like a detected one. The inline `+` in the
conversation creates a pin; `×` on a ticket/PR chip dismisses it and drops its pin;
removing a pin drops its key until the transcript names it again. Pins survive
`/clear`. The legacy `jiraKeysPinned` / `prRefsPinned` are still read, no longer
written (except `jiraKeysPinned` when no Jira base URL is set).

```
bin/ovr pin add|ls|mv|rm ─► GET|POST /api/pins, POST /api/pins/:id/move {to}, DELETE /api/pins/:id
   target: {overlordId | ptyId | sessionId} (+ level: room|session) | {cwd}
   session pins → OverlordSession.pins (sessionStore record) ─► Session.pins in snapshot
   room pins    → room-config file `pins`                     ─► Room.pins in snapshot
```

- **Levels.** Every pin shows a `Room` / `Session` tag (`client/src/components/PinLevel.tsx`);
  click moves it to the other level (room view: pick the session). A move carries title, text,
  done and owner, merges with an equal pin there, and writes the target before the source.
  Step groups do not move.
- **Default level** (`defaultPinLevel`, no `level` in the POST): link, file, note → room;
  ticket, PR, branch, TODO → session. An equal pin on either level is updated in place, so
  re-pinning does not undo the user's move. `PATCH` / `DELETE` without a level find the pin
  on either; `GET ?level=all` adds `roomPins`.
- Routes in `server/src/api/pinRoutes.ts`; pure logic in `server/src/session/pins.ts`: `classifyPinUrl` derives kind + title
  from the URL (no network), same URL = update, max 30 per target, `http(s)` only.
- `ovr` targets `$OVERLORD_PTY_ID`, else the nearest ancestor pid `/api/resolve` knows.
  `/api/resolve?ptyId=` exists for this — it does not need `~/.claude/sessions/{pid}.json`.
- Agents learn about `ovr pin` from the default agent rules and the `overlord-pins` skill
  (`skill-templates/overlord-pins`, linked by `bin/install-agent-defaults --apply`).

**TODO pins** (`kind: 'todo'`, text in `text`, `url: ''`) are a checklist, not chips:
`TodoList` in the session context panel and the room panel; `PinBar` skips them. They
dedupe by text, have their own cap (50, apart from the 30 link pins), and carry
`done` / `doneAt` / `doneBy: 'user' | 'agent'`. `PATCH /api/pins/:id {done, by}` checks
one off; `ovr todo add|ls|done|undo|rm` is the agent side (`done` sends `by: 'agent'`,
shown as an "agent" tag). The default agent rules tell agents to check items off.

Each TODO has an `owner`: absent = the user's, `'agent'` = the agent's (bot icon in the
row; click it to hand the item over). Ownership is a label only — anyone checks any item.
`POST /api/pins {kind:'todo', owner}` sets it (default user, also from the CLI);
`PATCH /api/pins/:id {owner}` reassigns. `TodoList` has All / User / Agent tabs; a new
item belongs to the active tab's owner (All → user). Agent side: `ovr todo add --agent`,
`ovr todo ls --agent|--user`, `ovr todo assign <id> agent|user`.

### Step groups

A script's step checklist (a skill's per-phase steps) shown in the session's TODO list as
one collapsible, read-only group — so the agent does not print the list in chat.

```
script ─► ovr todo steps <group> [--title T] < items.json     (≤ 2 s, session from $OVERLORD_PTY_ID)
       ─► PUT /api/todos/group { ptyId | overlordId | sessionId, group, title?, items }
            items: [{ id, title, status: open|done|skipped, note? }]   0..60, in display order
       ─► replaceTodoGroup ─► OverlordSession.pins ─► Session.pins in snapshot
```

- Steps are TODO pins (`owner: 'agent'`) with `group`, `groupTitle`, `skipped`, `note`;
  pin id `grp-<group>-<itemId>`, text `<itemId> <title>`. No second store.
- Full replace on every call: a lost call heals on the next, `items: []` (`--clear`)
  removes the group, the same `group` with a new `title` is the next phase. Max 5 groups
  per session; steps count toward neither the 50 TODOs nor the 30 pins. Session only.
- Read-only elsewhere: `PATCH` / `DELETE /api/pins/:id` on a step answer 409, so
  `ovr todo done` refuses it. The script's own state file stays the single truth.
- UI: `TodoGroup` (`client/src/components/TodoGroup.tsx`) — collapsed: label, `N of M`,
  the next step (first open one); expanded: every step with ✅ ⏭️ ▶️ ⬜ and its note.
  Session: a built-in card of its Views (`steps:<group>`, see [Views](#views)) on desktop and in the
  phone's details sheet, × removes the group; `StepList` draws the steps. Room panel: still on top of
  `TodoList` as a `TodoGroup` row. The phone sheet re-reads every 5 s while a group is shown.
- A script need not know `ovr`: `bin/ovr-steps-hook` reads `{ phase, steps }` (or
  `{ title, items }`) on stdin and shows it as group `steps` (`OVR_STEPS_GROUP`); silent, always exit 0.
  `bin/install-agent-defaults --apply` links it as `~/.claude/PLANS/.hooks/steps-changed`,
  the file a checklist script runs after each change when it exists.
- Route in `server/src/api/todoGroupRoutes.ts`, logic in `session/pins.ts`.

## Views

A **view** is a keyed panel in the session's right column that its producer replaces
as a whole — status that would otherwise repeat in every message (stage rows, decision
queues). Own format, no dependency; field names follow A2UI 1.0 (`surfaceId`,
`component`, action `{ name, surfaceId, sourceComponentId, context, userMessage }`),
so an A2UI adapter can feed the same store later.

```
agent message   <!--ovr:view <id> title="T" attention--> … <!--/ovr:view-->
                 ─► stateManager.syncMessageViews (parseViewBlocks) ─► Markdown view
script / agent  ovr view set <id> --component Decisions|Stages|Markdown|Diff [--title T] [--attention] < data
                 ─► PUT /api/views { ptyId | overlordId | sessionId, surfaceId, component, title?, attention?, data }
both            ─► replaceView ─► OverlordSession.views ─► Session.views in the snapshot
click           ─► POST /api/views/action { surfaceId, name: answer|explain|refresh, context: { decision, option? | options? } }
                 ─► { action: { …, userMessage } } + answered[decision] recorded ─► the client sends userMessage
```

- `SessionView` (`types.ts`): `surfaceId`, `component`, `title`, `attention?`, `data`,
  `updatedAt`, `source: message|push`, `answered?`. Rules in `session/views.ts`: max 8
  views per session, data ≤ 32 kB (Diff ≤ 96 kB), ≤ 30 items, ≤ 6 options per decision; full replace by
  `surfaceId`, position kept. `DELETE /api/views/:surfaceId` removes one.
- Data: `Markdown { markdown }` · `Decisions { items: [{ id, question, context?, found?,
  options: [{ key, label, result? }], pick?, pickWhy?, multiple?, where? }] }` · `Stages { items:
  [{ name, state: done|running|paused|open|skipped }], note?, link?: { label, url } }` · `Diff { diff }`
  (unified diff text).
- **Diff on screen** (`views/DiffView.tsx`, parser `lib/unifiedDiff.ts`): a block per file (path,
  `+a −d`, folds on click), `@@` lines as separators, old/new line numbers, word marks on a 1:1 line
  swap; first 400 rows, then "Show all"; Expand opens it full width (desktop). Folded summary:
  `2 files · +25 −3`. Rendered only from the pushed text — no git, no file reads.
- **Decisions on screen.** Answers whose labels are all ≤ 18 chars and carry no `result`
  sit on one line (`optionLayout`), others stack with the `result` under the label; the
  pick has a violet frame and ★, and a `★ Pick b — <pickWhy>` line under the options
  (`pick` is one key, or `a,c` for `multiple`; the status hook splits a `b — reason` pick).
  Each question has a `💡 explain` button. `multiple`: options are toggles and one **Send** posts
  `context.options`; the answer is stored as `a,c`. An item without options is an action
  outside the chat: no buttons, `→ <where>`, and it keeps counting as waiting.
- **Refresh.** `refresh` on the PUT (`ovr view set --refresh "<prompt>"`, ≤ 200 chars) is
  kept as `SessionView.refreshPrompt`; the card's ↻ sends it through the action route
  (`name: refresh`). It costs the agent a turn — the producer decides whether to offer it.
- **Actions.** The server builds `userMessage` from the stored view
  (`Decision 2 ("…"): b — fix now`; several: `a, c — retry; timeout`; a `result` follows its
  label in brackets), never from the request, so the route cannot be used to send arbitrary text. An answer survives a replace only while its decision is unchanged.
- **Marker blocks** (`session/viewMarker.ts`, client `lib/viewMarker.ts`): fence-aware;
  unclosed or empty blocks stay inline. A block replaces a view only when its message is
  newer than the view; a removal sets `OverlordSession.viewsClearedAt`, below which
  markers are ignored — re-reading the transcript never brings a removed view back.
  In the conversation every marked block is a `<details class="viewStub">` line that
  expands the original in place; its "show" button opens the view (phone: the details
  sheet).
- UI: `components/views/ViewStack.tsx` — collapsed cards (title, one-line summary, age),
  views with `attention` first, × removes, open state per session+id in localStorage.
  Desktop: under Branch in the session context column. Phone: a section of the details
  sheet (`/api/lite/details` returns `views`, `backgroundTasks`, `backgroundProgress`; the
  sheet re-reads every 5 s while a view, a step group or a running command is shown).
- **Pinned answers.** The pin on an answer's bubble (`PinAnswerButton`, desktop) copies its text to
  the room as `answer-<timestamp digits>` (`PUT /api/views` with `level: 'room'`; room config
  `answers`, max 20, `session/roomAnswers.ts`). Every session of the room and the room view show it.
  Its Room / Session tag (`PinLevel`, `POST /api/views/:id/move`, target written first) turns it into
  a Markdown view of one session (max 5) and back. `Room.answers` in the snapshot has no text:
  the card reads `GET /api/views/:id/text` when it is unfolded. Agent views stay session-only.
- **Window.** ⤢ on a Markdown card opens its text in `ReadingDialog`, the folded card stays as it is.
- **Built-in cards.** `ViewStack` also draws what the client already has, after the
  stored views: one card per step group (`steps:<group>`, from the session's pins) and
  **Background** (`background`, from `backgroundProgress`; open while something runs
  until the user folds it). Nothing is stored for them; `PUT /api/views` refuses the id
  `background`, and `:` is outside the id pattern. The state bar's "Running in
  background" line opens the Background card.
- **Attention.** `viewAttentionCount` (`session/views.ts`): unanswered decisions of views
  marked `attention`, other such views count 1 → `Session.viewAttention` (derived, in the
  full and lite snapshots, absent at 0) → a violet count pill on the session row
  (`RoomTabs`, phone `SessionList`). It clears when every decision is answered, the
  producer replaces the view without `attention`, or the view is removed — not on open.
- **Status hook.** `bin/ovr-status-hook`, linked by `bin/install-agent-defaults --apply` as
  `~/.claude/PLANS/.hooks/status-changed` (git-hook style: the file's presence is the
  switch; a script that prints an end-of-turn status block runs it). stdin: `{ ticket,
  title, url, stages: [{ name, state }], agent, steps?, qa?, pending: [{ id, what, context?,
  found?, options: [{ key, label, result? }], pick?, multiple?, where? }] }`. It sets
  `delivery` (Stages: link, stages, `Agent: … · Steps: … · QA: …` note, ↻ = `OVR_STATUS_REFRESH`,
  default `Show the current status again` — a sentence, because a slash command
  is unknown to Codex and Antigravity) and `for-you` (Decisions, `attention`; removed when
  nothing is pending). Only when both calls succeed does it print one line
  (`[X-1](url) · resolve ⏸️ · 👉 You: 2 waiting, see Views`) for the caller to print in
  place of its block; otherwise nothing, and the caller prints the full markdown — so
  outside a session, with the server down, or over a limit, nothing is lost. Always exit 0.
- Agents learn it from the default rules (`agentInstructions.ts`, "Views").

## Context column layout

A thin rail (`ContextRail`) sits between the middle and the right context column of the session,
raw-terminal, note and room panels. `‹` widens the column over the whole panel, `›` hides it so the
middle fills the width; the opposite button goes back. In the hidden layout the rail stays at the
right edge with `‹` and a violet dot when a view waits on the user (`Session.viewAttention`).
One choice for all panels (`hooks/useContextLayout`, localStorage `overlord:contextLayout`,
a window event keeps open panels in step). The row carries `data-ctx-layout`, the middle
`data-ctx-main`, the column `data-ctx-aside`; `global.css` hides with `display: none`, so the
composer draft, scroll and terminal stay mounted (xterm refits on its own). Presenting hides the rail.

### View chips in the conversation

A Bash row that ran `ovr view set <id> [--title "…"]` gets a chip under it (`detail/ViewChips`,
parser `lib/viewChips.ts`; in a folded tool group the chip stays visible under the group). A click
(`showOrRestoreView`) brings the context column back if hidden, then: the view is shown → open and
scroll to it; it was closed → `POST /api/views/restore` puts back the closed copy
(`OverlordSession.closedViews`, newest first, max 8, kept by `DELETE /api/views/:id`, never in the
snapshot), else the newest `<!--ovr:view id-->` block in the loaded feed (`fromMessage`); nothing
left → the chip reads "no longer available" for 2.5 s. The marker stubs' "show" uses the same path.
The chip shows the latest version of the view, not the one that row pushed.

## Session worktrees

A session that creates a git worktree keeps its process in the room folder and works
there with `cd ../repo-x && …`, so neither `cwd` nor the room's branch shows it.

```
transcript: `git worktree add` (Claude, Codex) / EnterWorktree
   ─► worktreeEventsFromCommand ─► mergeWorktrees ─► record.worktreePaths (last used last, cap 10)
snapshot: paths still linked to the session's repo on disk ─► Session.worktrees { path, name, branch }
```

- `git/worktrees.ts` parses commands and confirms each path by reading the `.git` files
  (cached 5 s, no git process). A refused `add`, or a path only quoted, never shows.
- `cd`, `git -C` and edited files decide which worktree is current. A removed one drops
  out of the snapshot; the record keeps the path. The list survives /clear.
- Subagents' own worktrees are ignored, as are ones another session created.
- **Rooms:** a session whose own `cwd` is a linked worktree is shown in the room of the
  repo's main folder (`homeRoomCwd()` in `roomConfig.ts`; setting `groupWorktrees`, absent
  = on). Display only. The main folder is saved as `OverlordSession.worktreeBase` (30 s sweep), so
  the session stays there once the worktree is deleted. *Move to room…* wins and can also
  pick the worktree's own room. Notes and pins of that own room show only there.
- **Created long ago:** transcripts are read from the end, so an old `worktree add` is out of sight. When a
  session works in a worktree of its repo that it is not known to have made, `worktreeBackfill.ts` reads
  the whole transcript once per folder for the command that made it.
- UI: `WorktreeTag` on phone session rows (the desktop sidebar has no mark: too narrow), `WorktreeBadge` (context column, header), `SessionFiles` (bar and folder switch
  over the Files tree), rows in the phone's details sheet.
- The `/api/room-file*` routes and `pathGuard` accept these folders besides rooms.

## Branch sync & fetch

The line beside a room's branch (`GitSyncStatus`: to commit · to push · to pull) reads
local refs only, so "to pull" is as old as the checkout's last `git fetch`. The line says
how old: `fetched 3 h ago`, from `FETCH_HEAD`'s mtime (`git/gitFetch.ts` `readLastFetch`,
no spawn; an empty `FETCH_HEAD` is a failed fetch and does not count; a linked worktree
also counts a fetch made in the main checkout) → `Room.gitFetchedAt`.

```
↻ click         ─► POST /api/git/fetch { cwd }             ─► one `git fetch` (30 s, never prompts)
open panel      ─► POST /api/git/fetch { cwd, auto: true } ─► same, unless fetched < 1 h ago
                                                               or OVERLORD_AUTO_FETCH=0
                ─► readGitAhead ─► noteLiveGitStatus ─► snapshot
```

- The server has no fetch timer. The background fetch is the client's: only while the
  line is on screen (session context column or room panel) and the tab is visible — on
  open when the last fetch is over an hour old, then checked every 5 min. Silent; a
  failure is not retried for an hour. A manual failure shows `fetch failed` (reason in
  the tooltip).
- Fetch only: nothing is pulled or merged, the working tree is untouched.

## Moving sessions between rooms

A room is a folder: sessions are grouped by `cwd`. A session can be shown in another
room without touching its process — the move is **logical**.

- **Optional group:** Move to room offers the destination’s existing groups (from `GET /api/rooms`). `POST /api/sessions/room` accepts `group`: omit to preserve the current group, `null` to ungroup, or an existing destination group name. The room and group are saved together; a vanished group returns 409 without moving the session.
- **New session in a group:** the "+" on a group head in the room list (`RoomTabs`, hover) opens the spawn dialog for that room; `terminal:spawn` / `terminal:spawn-raw` carry `group` (≤ 40 chars). Claude: queued as spawn metadata (`pendingSpawnMetadata`), patched when the record lands; Codex, Antigravity, OpenCode and shells: `setSessionGroup` right after the record is created. External terminal modes ignore it.
- **Storage:** `OverlordSession.roomCwd` (absent = home room). It lives on the overlord
  record, so it survives `/clear`, `/compact`, resume and restart.
- **Grouping:** `getSnapshot` groups by `sessionRoomCwd()` (`roomCwd`, else the home room: `cwd`, or the repo's main folder for a worktree), reading overrides in its
  existing `listActive()` walk. `Session.roomCwd` reaches the client only when it
  differs from `cwd`.
- **What does not move:** spawn, resume, transcript paths and session matching keep
  using `cwd`. The room header shows the target room's branch and PR; the detail panel
  header shows a "runs in `<folder>`" chip on a moved session.
- **Room-scoped actions follow the shown room:** anything room-scoped must go through
  `sessionRoomCwd(rec)` (`roomConfig.ts`), not `rec.cwd` — `ovr pin --room`,
  `ovr todo --room`, and the archive slug.
- **API:** `GET /api/rooms`; `POST /api/sessions/room` `{ overlordId | ptyId | sessionId,
  room: <id | folder | name> | null }` (`null` = home). 404 unknown, 409 ambiguous name
  with `candidates`. Targets are the rooms currently in the office; a move never
  creates a room.
- **UI:** session menu → *Move to room…* (`RoomPicker` in `DeskMenu.tsx`).
- **CLI:** `ovr room ls`, `ovr room move <room>`, `ovr room move --home`.
- **Wrong-room hint:** when none of a session's own PRs (`ownPrRefs` + `buildWorkRows`) is
  in the room's repo (`Room.repo`, read from `prCache`'s origin cache — no extra spawn),
  the Pins tab's PR section shows a small *Move to <room>* button for a room with that
  repo checked out, preferring the one on the PR's head branch (`lib/roomMismatch.ts`,
  `RoomMismatchNotice.tsx`). The reason is in the tooltip; no matching room → nothing shown.

## Session admin from ovr

`bin/ovr session ls|open|archive|unarchive|delete` lets an agent open, archive and delete sessions (`api/sessionAdminRoutes.ts`).

- **Resolution:** `resolveSessionRef` matches an overlordId or sessionId exactly, else a name, case-insensitively and in full. Live sessions come from the snapshot and archived ones from `archiveManager`, one entry per overlordId. More than one match → 409 with `candidates`. `self` names the calling session (`ptyId`/`overlordId` in the body).
- **Routes:** `GET /api/sessions/find?q=&archived=1`; `POST /api/sessions/admin/{archive,unarchive,delete}` with `{ ref, yes?, force?, self? }`. They run the same code as the UI. Archive uses `archiveSession` (extracted from `POST /api/archive/:id`), unarchive uses `unarchiveSession`. A live delete goes through `deleteSession`, an archived one through `deleteArchivedSession`. The log line names the caller: `via ovr, by <ovrId>`.
- **Open:** `POST /api/sessions/admin/open` `{ ref }` resumes a closed session (an archived one is unarchived first) through `openClosedSession` in `autoResumeBootstrap.ts`, the boot auto-resume path for one session. A running session → `alreadyOpen`; no transcript or no provider CLI → 409.
- **Guards (server):** `delete` without `yes` is a dry run. A `working` session needs `force` (423). The caller's own session must be named `self` (403).
- **Consent** is an agent rule, not a server switch (the default instructions' "Opening, archiving and deleting sessions" section): use `--yes` only with the user's approval of this deletion, or a "delete without asking" given in the same conversation.

## Shared agent config

`CLAUDE.md` and `.claude/skills` stay the one source; Codex and Antigravity read them too,
with no clicks and nothing in `git status` (`session/sharedAgentConfig.ts`). Setting
`sharedAgentConfig` (Settings → Integrations → Agent Rules, absent ⇒ on;
`OVERLORD_SHARED_AGENT_CONFIG=0` forces off).

- **Boot** (each step only when the agent's config folder exists):
  `~/.codex/config.toml` top-level `project_doc_fallback_filenames` gains `"CLAUDE.md"`
  (Codex reads it in folders with no `AGENTS.md`); `~/.agents/skills/<n>` → junction to each
  `~/.claude/skills/<n>` (Codex user skills; a taken name is skipped);
  `~/.gemini/config/skills.json` gets `~/.claude/skills`, plus, for each symlinked skill
  there, its real parent folder with `include_only` — agy skips a skill folder that is itself
  a link.
- **Spawn** (`PtyManager.spawn` / `RemotePtyManager.spawn` → `prepareSharedAgentFolder`, only
  for a `codex` or `agy` executable, first attempt only, best-effort): in the repo root
  (`git rev-parse --show-toplevel`), `.agents/skills` → junction to `.claude/skills` (Codex
  and agy both scan it), and `.agents/rules/overlord-claude.md`, an always-on rule
  (`trigger: always_on` is required — without it agy treats the file as on-demand) holding
  `@[CLAUDE.md](../../CLAUDE.md)` (relative; absolute include paths are not expanded). Both
  go in a marked block of `git rev-parse --git-path info/exclude`.
- **Never someone else's file**: an existing non-junction `.agents/skills`, a rule file
  without `<!-- overlord:managed shared-rules -->`, or an `AGENTS.md` in the root
  (agents read that instead) → skipped, reported.
- **Skills other agents drop**: Codex and agy need frontmatter with `name` and
  `description` that parses as YAML; Claude tolerates neither missing nor loose ones
  (an unquoted `Usage: /x` drops the skill). `skillProblem()` reports them.
- **Status / removal**: `GET /api/shared-agent-config[?cwd=]` (folder status falls back to
  a read-only look at disk after a restart; `skillIssues` lists skills others will not
  load) → room context row "Agent rules" and `ovr agents status`.
  `ovr agents unlink [DIR] [--yes]` (→ `POST /api/shared-agent-config/unlink`, dry run
  unless `--yes`) removes only verified-managed items in one folder; with the setting on,
  the next Codex/agy spawn there links it again. Global files are never removed.

## Lazy MCP

Opt-in (`settings.json` → `lazyMcp.enabled`, Settings → Integrations → MCP
Servers; `OVERLORD_LAZY_MCP=0` forces off). Cuts the per-session cost of stdio
MCP servers that most sessions never call — `chrome-devtools-mcp` was ~100 MB
per idle session.

```
claude ──stdio──▶ overlord-lazy-mcp ──(first tools/call)──▶ chrome-devtools-mcp ──CDP──▶ Chrome :9223
                  answers initialize + tools/list               one per session        shared, started on demand
                  from <name>.cache.json
```

- **Spawn hook.** `ptyManager.spawn` → `withLazyMcpConfig()` (`pty/lazyMcp.ts`)
  appends `--mcp-config ~/.claude/overlord/lazy-mcp/mcp-config.json` to every
  claude spawn (new, resume, fork, auto-resume). A server in that file replaces
  the same-named entry from `~/.claude.json` for that session — verified, only
  the shim starts — so the global entry can stay for sessions started outside
  Overlord. Missing binary or any error → args unchanged; a spawn is never blocked.
- **Shim** (`packages/lazy-mcp`, Go). Cache hit → handshake and lists served
  locally, no child. First other request → ensure Chrome (shared mode), spawn
  the real server, replay the client's `initialize` under an internal id, send
  `notifications/initialized`, then pipe lines both ways. Cache miss → same
  activation at `initialize`, then fetch the announced lists and write the
  cache. Cache key = resolved executable path + size + mtime + args, so an npm
  upgrade or a browser-mode change rebuilds it. Real server exit → in-flight
  calls get a JSON-RPC error, next call respawns. stdin EOF → kill the child's
  process group (chrome-devtools-mcp starts a watchdog).
- **Browser modes** (per server): `shared` → `--browserUrl` + shim launches
  Chrome detached on `sharedBrowser.port` / `userDataDir` (default
  `~/.cache/overlord-chrome`) if nothing answers; it survives sessions and
  Overlord restarts, logins are shared. Default port 9223, not 9222: a normal
  Chrome with remote debugging on (chrome://inspect) holds 9222 and 404s
  `/json/version`; the shim reports such a port as taken instead of launching.
  `isolated` → `--isolated`. `none` → args as-is.
- **When the real server will not start** (not installed, crash at startup),
  the shim does not fail the connection, it tells the agent what is wrong. `initialize`
  succeeds with the diagnosis in `instructions`. `tools/list` gives the cached
  tools, or a single `setup_help` tool whose description is the diagnosis.
  `tools/call` returns an `isError` result holding it. The diagnosis says what
  failed (a command missing from PATH, or the exit plus the last stderr lines), the fix (`--fix-hint`,
  e.g. `npm i -g chrome-devtools-mcp`) and the log path. Every call retries the
  start. Once it works, the shim sends `notifications/tools/list_changed`, so no reconnect is needed.
- **Command resolution** (`resolveServerCommand`): a path as given, else PATH.
  For the default `chrome-devtools-mcp` (a known package), when it is not
  installed, the shim runs `npx -y chrome-devtools-mcp@latest`. A user-set command is never
  rewritten.
- **Status.** `GET /api/lazy-mcp` — one `ps` per request, never on a timer:
  shim count, how many started the real server, cache presence, same-named
  entries in `~/.claude.json`, and `command { resolved, found, via?, fixHint? }`.
  Settings shows "Command not found" with the install hint.
- **Rebuilding on Windows.** A running `overlord-lazy-mcp.exe` cannot be
  overwritten, only renamed: build to `.new.exe`, move the old one to `.old.exe`
  (gitignored), then rename the new one.
- **Logs.** `~/.claude/overlord/lazy-mcp/<name>.log`, truncated past 1 MiB.

## Mute agents' voice

Agents and skill scripts speak with `say`. `bin/say` is a shim linked as
`~/.local/bin/say` by `install-agent-defaults` (on Windows a one-line script that runs the
repo's file, since `ln -s` copies there; that dir must precede `/usr/bin` on
PATH; the installer warns otherwise). Each call does `GET /api/speech/agent-muted`
(1 s timeout):

- **not muted / server down** → runs the real say (`OVERLORD_REAL_SAY`, else `/usr/bin/say`, on Windows `bin/say-windows`) with the same args as a child and waits (fail-open: an alert is never lost because Overlord is off);
- **no `-v` and Polish text** (diacritics or common Polish words) → adds `-v <first pl_PL voice>`
  from `say -v '?'` (e.g. Zosia); the default voice is usually English. Other text keeps the default;
- **`-o` / `--output-file`** → always the real `say` (renders a file, no audio);
- **muted** → no sound; prints `🔇 say (muted): <text>` and `POST /api/speech/muted-say`
  with `ptyId` (`OVERLORD_PTY_ID`) or, failing that, the nearest ancestor pid
  `/api/resolve` knows. `stateManager.addMutedSpeech` adds an `ActivityItem` of kind
  `'speech'` to `session.mutedSpeechItems` (in memory, last 50), merged into
  `activityFeed` by time on every transcript refresh (`mergeByTime`), and into
  `/activity-before` pages (the snapshot carries only the feed tail). DetailPanel shows it
  as an assistant bubble headed "🔇 said aloud — muted";
- **muted mid-sentence** → muting (any path) fires `installStopSpeechOnMute`
  (`server/src/speech/stopAgentSpeech.ts`): `pkill -f '^(/usr/bin/)?say( |$)'` kills the
  real `say` at once. The shim runs as `bash …/say`, so it survives, sees its child die
  (status > 128) with mute on, and swallows the text as above. On Windows nothing is
  killed: the voice asks for the mute every 0.5 s and exits 143 itself.

**Windows voice.** `bin/say-windows` takes the macOS options and pipes the text (UTF-8) to
`say-windows.ps1`, which speaks with the installed desktop voices (`System.Speech`; the newer
OneCore-only voices are not visible to it). `-o` writes WAV. A voice that is not installed
falls back to the default one, or to a Polish / English voice when the default has the other
language. Tests: `sayWindows.test.ts` (`SAY_SILENT=1`, no sound).

Toggle: `settings.agentSpeechMuted` — header speaker button, Settings → Voice, or
`ovr mute on|off|status`. The default agent rules tell agents not to work around it.

**Heard speech is shown too.** After a `say` finishes aloud the shim reports it in the
background (`muted-say` with `heard: true` → item `speechMuted: false`), so a phone user,
who cannot hear the laptop, still reads it. Bubbles are tagged "🔊 said aloud" or
"🔇 said aloud — muted" (desktop `DetailPanel`, phone `feedModel` → `Conversation`). Items
without the flag are muted (older).
Not covered: `/usr/bin/say` by absolute path, and processes whose PATH lacks
`~/.local/bin` (launchd, cron).

## macOS speech

Voice input has two speech-to-text engines, picked in Settings → Voice → Speech engine (`voiceInput.provider`):

- `webspeech` (default): Chrome's Web Speech API in the browser. Audio goes to Google. Chrome only.
- `macos`: Apple on-device `SFSpeechRecognizer` in a native helper on the server's Mac. Audio stays local. Works in any browser.

Flow for `macos`:

```
MacSpeechProvider (client) ──speech:start|stop|reset──▶ wsHandler ──▶ MacSpeechRelay ──stdin JSON──▶ overlord-speech
          ▲                                                                                        │
          └──── window 'overlord:speech' ◀── useOfficeData ◀── speech:result|error ◀──stdout JSON──┘
```

- Each socket (browser tab) gets its own helper process, started on its `speech:start` and killed on its `speech:stop` or disconnect. A shared helper let one tab's `reset` wipe the utterance another tab was capturing.
- The helper sends the full utterance text on every event, the same contract as `WebSpeechProvider`. Apple ends recognition tasks on its own; the helper restarts them and carries finalized text forward.
- `requiresOnDeviceRecognition` is always on. A language with no on-device model fails with an error, never a silent cloud fallback. `overlord-speech --selftest <lang>` reports support. On macOS 15, `en-US` is on-device; `pl-PL` is not.
- macOS permissions (Microphone, Speech Recognition) go to the app that launched the server (Terminal, iTerm, IntelliJ). The Info.plist with the usage strings is embedded in the binary by `build.sh`; without it macOS kills the helper on first mic access.
- `GET /api/speech/mac` → `{available, reason?}` (darwin + binary built). Settings disables the option when unavailable.
- The voice agent (wake/stop words) still runs in the browser, so an Overlord tab must be open.

## Mic languages

- `voiceInput.languages` (Settings → Voice → Recognition → Languages): comma-separated BCP-47 tags the mic switches between, default `en-US, pl-PL`, max 8; invalid tags are dropped by `sanitizeVoice`. `voiceInput.lang` is the one in use on the laptop.
- Laptop: a chip left of the composer mic (`VoiceLangChip` in `DetailPanel.tsx`). Two languages: a click switches; more: a native menu. It writes `voiceInput.lang`, or the session's `voiceOverride.lang` when that session has one.
- Phone: the listening bar's language buttons come from the same list (`/api/settings`, fetched once per page). The choice stays per device (`overlord:mobileDictationLang`); a language dropped from the list falls back to the browser's, then the first.
- Labels: primary subtag in capitals (`PL`); two variants of one language show the full tag (`parseLanguages` in `lib/voiceConfig.ts`).
- With the `macos` engine a tag needs an on-device model (see above): `pl-PL` has none on macOS 15. `voiceInput.macFallback` (default on; Settings → Voice, under the engine) then runs that language on Chrome's engine instead: `GET /api/speech/mac/lang?lang=` asks the helper's `--selftest` once per language (cached), and `effectiveEngine()` in `lib/voiceConfig.ts` picks the engine `useVoiceAgent` gets. The language chip's tooltip says "via Chrome".

## Remote access

Overlord stays on the laptop; a phone reaches it over Tailscale. The server keeps its loopback bind and needs no token: only devices in the user's tailnet can connect.

- `tailscale serve --bg "http://[::1]:5173"` publishes the Vite dev server at `https://<machine>.<tailnet>.ts.net` (needs MagicDNS and HTTPS certificates enabled in the Tailscale admin console). The bare `5173` form proxies to `127.0.0.1` and returns 502: Vite listens on the IPv6 loopback only. **Never `tailscale funnel`** — that is the public internet, and the API is a terminal with no login.
- The client opens its WebSocket on the page's own origin (`lib/wsUrl.ts` → `/ws`, proxied by Vite), never `localhost:3173`.
- Vite accepts the hostname through `server.allowedHosts: ['.ts.net']`.
- `originGuard` rejects the tailnet name until it is listed in `~/.claude/overlord/remote-hosts` (one hostname per line, read at boot; restart the server after editing). A listed name is accepted as `Host` — the Vite proxy forwards the original one — and as an `https://` origin. `OVERLORD_ALLOWED_ORIGINS` / `OVERLORD_ALLOWED_HOSTS` still work, but a server restarted from a shell without them locks the phone out with 403, which is why the file exists.
- Every device in the tailnet gets full terminal access. On a shared tailnet, restrict the machine with Tailscale ACLs.
- The laptop must be awake. There is no mobile layout yet.

## Shared room order

Room order and per-room session order are the same on every device. They used to live only in localStorage, which is per origin: the laptop (`localhost:5173`) and a phone (tailnet hostname) each kept their own.

- Stored in `GlobalSettings.roomsListOrder` / `roomSessionOrder` (`globalSettingsStore.ts`), validated by `sanitize()` (strings, 500 entries max), sent to clients in `snapshot.settings`.
- Client: `lib/syncedLayoutStore.ts` backs `useRoomsListOrder` and `useRoomOrder`; `useLayoutSync(snapshot.settings)` feeds the server value in. Mounted by both app shells.
- Server value present → the client adopts it and never pushes in response. Absent → only a loopback origin seeds it, so a phone cannot win that race with an order it built from the snapshot.
- A local change PATCHes `/api/settings` after 300 ms. Until that lands (plus 1 s), incoming values are ignored — a snapshot built before the PATCH would undo the change.
- Still per device: hidden rooms' local overlay, collapsed groups, panel sizes.

## Mobile shell

A phone gets its own interface, `packages/client/src/mobile/`: a session list and one conversation. `main.tsx` picks the shell with `useShell()` and lazy-loads it, so a phone never downloads the office (terminal, editors, speech).

- **When:** viewport ≤ 820 px. `?desktop=1` / `?mobile=1` force a shell and are remembered in `overlord:shellOverride`; `?shell=auto` forgets.
- **Shared with the desktop:** `useOfficeData` (same WebSocket, in lite mode — below), `useMarkSeenOnOpen`, `QuestionPrompt` (restyled through its `styles` prop by `question.module.css`), `renderMarkdown`. Sending uses the desktop's `terminal:inject`; permission answers and Stop use `POST /api/sessions/:id/inject`.
- **Read on phone:** `useMarkSeenOnOpen(..., {autoReadVisible: true})` marks a completed turn read after 300 ms in the visible open conversation, including while dictating. Hidden tabs stay unread; switching away cancels the pending mark. After the review POST succeeds, `confirmRead` updates the local snapshot immediately instead of waiting for a throttled WS tick (up to 30 s while idle). Receipts carry the displayed-message fingerprint locally so a late acknowledgement cannot mark a newer reply read. The desktop keeps its interaction requirement for a turn that ends while already open. A route that arrives before its snapshot retains its opening intent until the session is loaded.
- **List** (`groupSessions.ts`): every visible room in the shared order (also one with no live session), sessions in desk order, plus pinned "Starred" and "waiting for you" sections. Each room has a "⋯" menu (New session — quick spawn, opened once it appears; Hide room) and an "Inactive" group, last, loaded from `GET /api/lite/inactive?room=` when opened. Hidden rooms sit in a folded "Hidden rooms" section with Show; the flag is the room config's `hidden`, so the desktop follows (`seedFromServer` applies a server-side flip after the first sighting).
- **Conversation:** opens on your last message with the reply below it (read long answers from the start); while the agent works it follows the end. ↑ / ↓ jump buttons appear only while scrolling and only when they lead somewhere (start of the message you are in / latest). The steps row the agent is on is violet with moving dots. A closed session (from "Inactive") reads its transcript via `activity-before` and shows "Resume session" instead of the composer; the lite snapshot sends it because it is the focused one. The bottom "⋯" is session-only: Notes, Details, Stop, Close, Archive. A direct star button is in the session header; its confirmed change updates the carousel locally without waiting for the WS interval.
- **Feed** (`feedModel.ts`): user and assistant messages; tool calls, thinking and harness-authored user content collapse into one "N steps" row per stretch. The server sends only the last 60 items; "Show earlier" raises the limit by 60.
- **Readability:** sizes are `rem` of the 16 px root. Nothing under 0.83rem, state shown by glyph + word + colour, touch targets ≥ 48 px, no shadows or animation.
- **Menu scope:** the crown at the top left opens `AppMenu` (New session, update/data preferences, global agents’ voice mute, desktop view); the lower ⋯ opens only conversation actions. New session uses the active conversation’s room, or offers a room picker on the list. The star at the top right toggles only the current session; it replaces the app hamburger, so the header keeps two controls. Update/data preferences remain per device, voice mute applies to all sessions.
- **Phone navigation:** the session title/room/status stay at the top; Back to sessions, previous/next view arrows and the session menu are in a compact bottom bar. Horizontal swipes across the conversation or session list cycle through a loop of list → starred sessions → list (both directions), in the shared list order. Inputs, menus, selections, code blocks, horizontal scroll areas and screen-edge system gestures are excluded. Vertical scrolling stays native. Session-to-session swipes replace the hash history entry so Back returns to the list. The jump-to-latest controls are anchored inside the conversation viewport, above the composer/navigation even when the input grows. Dictation follows the newest words inside the textarea without focusing it or opening the keyboard; manual edits retain normal scrolling.
- **Composer:** Enter is a new line, only the button sends. Drafts are kept per session in sessionStorage. The viewport meta sets `interactive-widget=resizes-content` so the composer stays above the keyboard.

### Lite snapshot (phone data use)

The full snapshot is 250–600 KB re-sent several times a second — about 190 kB/s measured, 680 MB an hour. A phone connects to `/ws?lite=1` and gets a different stream:

- **Payload:** `toLiteSnapshot()` (`session/liteSnapshot.ts`) — a strict subset of the full snapshot, same field names. Live agent sessions only (no closed, raw or note), ~12 fields each, a 140-char preview; rooms with none are dropped. The focused session carries the last `feedLimit` feed items (default 60, `snapshot:focus {feedLimit}`), without tool input/result payloads, plus `feedOffset` so the client keys rows by absolute index. Settings shrink to the shared order, filtered to the rooms sent.
- **No timestamp** in the payload, so unchanged state serializes identically and is not re-sent (`LiteClient.lastPayload`).
- **Rate:** per-phone update interval, default Auto: 2 s (`LITE_MIN_INTERVAL_MS`) while the focused agent works, at least 30 s while idle; on the list any working agent keeps the faster rate. Working/idle transitions wake the stream, so completion and permission prompts do not wait for the idle timer. A fixed interval is also available, configurable from 2–300 s via the list’s update button or conversation menu → Update frequency. Stored on that device in `overlord:mobileUpdateSeconds` and `overlord:mobileAutoUpdates`. The connection URL declares `intervalMs` and `autoUpdates=1` before the first snapshot; `snapshot:focus {minIntervalMs, autoUpdates}` updates it live and after reconnect. The server clamps the value and coalesces background changes until that client’s interval ends; opening a conversation and loading earlier messages still fetch immediately.
- **Starred status dots:** the bottom carousel shows one colored dot per starred conversation, in carousel order, with a ring on the open one. New phone clients opt in with `/ws?lite=1&delta=1`. After a full baseline, `snapshot:lite-update` sends only the changed focused session and/or `{sessionId,status}` updates for other starred sessions; off-screen reply text and tool content are not streamed. Focus/list changes, reconnect and roster changes refresh the full baseline. Older clients keep full lite snapshots. Auto stays at its active interval while either the focused or any starred agent works. Status-only updates preserve the focused session/feed references and skip turn-state hysteresis for cached off-screen sessions.
- **Network-aware Auto:** the phone’s `useMobileNetwork` observes `navigator.connection` changes. Wi-Fi/Ethernet use the chosen active interval (default 2 s); cellular, unknown networks and browser Data Saver use at least 10 s. Speed classes such as `effectiveType: '4g'` never imply Wi-Fi. Browsers without network-type reporting use the conservative interval; Update frequency → Connection offers a per-device Auto/Wi-Fi/Mobile override (`overlord:mobileNetworkMode`). Changing networks updates the live server interval without reconnecting. Fixed manual intervals bypass this policy.
- **Nothing else:** no `terminal:*` links, no archive/artifact events. `broadcastRaw` passes only `session:replaced` and `server:shutdown` to lite clients.
- **Compression:** `permessage-deflate` for remote clients. An `upgrade` listener registered ahead of ws's own drops the extension offer for loopback hosts, so local tabs stay uncompressed (ws reads the offer before `verifyClient`).
- The phone sorts with the order from the snapshot and never feeds it into the synced stores — a filtered order written back would truncate the real one.

**Server logs are on demand for every client:** `log:history` and `log:entry` go only to sockets that sent `logs:subscribe` (the LogsPage). They used to be pushed to every tab, 100 KB of history per connect.

## Starred sessions

A session can be starred; starred sessions are listed in a virtual "Starred" room above the room chips and stay in their own room as well.

- **Data:** `OverlordSession.starred` (same path as `group`: `stateManager.setSessionStarred` → `sessionStore.patch`), so it follows the lineage across /clear, resume and restart and is shared by every device. `PUT /api/sessions/:sessionId/star` with `{starred: boolean}`. Sent in the full and the lite snapshot.
- **Desktop** (`RoomTabs.tsx`): the virtual tab `STARRED_ROOM_ID` is drawn before the real ones, only when something is starred. Not draggable or hideable; folds like a room. Rows come from `roomsForStarred(rooms, allRooms)` — listed rooms in order, then the rest — so a starred session in a hidden room is reachable. A starred session stays listed after it closes (like a grouped one). Toggle: the star on a row, or the session menu (`DeskMenu`). Needs `showRoomTabSessions` on, like every session row.
- **Phone:** a "Starred" section at the top of the list (`groupSessions().starred`), and a star button in the conversation header. Live sessions only.


## Session menu in the room list

Every session row in `RoomTabs` has the conversation's menu (`DeskMenu`): "⋯" on hover, or right-click. Close and Archive lead it; the session need not be open.

- **One menu per list**, not per row: `RoomTabs` keeps `{x, y, roomId, id}` and mounts `DeskMenu` with `at` (no button of its own, clamped to the window) until `onDismiss`.
- **Actions** come from `App` as `sessionActions` through `Office` (stable identities). Archiving or deleting the open session closes its panel; a working one goes through `requestStop` first.
- **Differences from the conversation:** Delete needs a second click (`confirmDelete`); "Copy conversation" and "Presentation mode" are absent, they need the open conversation.

## Title & summary aside

The composer menu's "Generate a title" and "Summarize this conversation" do not prompt the session's agent. `POST /api/sessions/:id/side-task {kind}` answers 202 and runs a hidden `claude -p` in the query worker (`ai/sideTasks.ts` → `runClaudeQuery`, priority, no MCP). Its input is a text excerpt of the transcript: user and assistant text only (no tool calls/results, thinking or `isMeta`), the newest ~40k chars plus the first user message, with the session's ticket keys and branch.

- Title → `stateManager.applySideTitle` (same `nextNameForTitle` rename as the `<<overlord:title>>` sentinel).
- Summary → a `kind: 'summary'` feed item (`Session.sideItems`, merged by time like muted speech), persisted in `OverlordSession.sideSummaries` (full history, oldest first). Q&A → Summary shows all saved summaries newest first with dates; generating a new one preserves earlier entries. The focused snapshot carries `summaryHistory`, while other sessions carry only `lastSummary`. `/clear` drops them.
- `Session.sideTask` drives the "Generating title aside…" / "failed — Retry" line above the composer; a failure clears itself after 60 s.
- Models: `haiku` (title), `sonnet` (summary); `OVERLORD_SIDE_MODEL` overrides both.

## Automatic title from the first words

"Title from the first N words of the first message" in the New Session dialog. Saved at once in `GlobalSettings.autoTitle` / `autoTitleWords` (1–20, default 6), so every device shares it; quick spawn, Fast session and the phone follow it too.

- `terminal:spawn` carries `autoTitleWords` (phone: `autoTitle: true`, the server reads the saved count, because the lite snapshot has no such setting). It lands on `OverlordSession.autoTitleWords`, which means "waiting for the first message"; until then the session keeps its temporary name.
- `stateManager.applyAutoTitle` reads the first typed message through `readConversation`, skipping synthetic texts and slash commands, renames with `titleFromFirstWords` (`...` only when cut, 80 chars max) and drops the field. Any other rename (manual, sentinel, side title) drops it too.
- OpenCode has no transcript: the title comes from the text sent through Overlord's composer (`terminal:inject`); a message typed in its terminal is not seen.
- Embedded sessions only: Bridge and Direct start outside Overlord.

## Q&A answers

The Q&A tab (`server/src/session/questionIndex.ts`, `GET /api/sessions/:id/questions`) pairs each typed question with an answer:

- **Marked answer first.** A default agent rule (`agentInstructions.ts`, "Mark your answer") asks agents to put a line `<!--ovr:answer-->` before the text that answers a question. The first marked text after a question is its answer and later texts don't replace it. The marker is stripped in `answerMarker.ts` from the feed (Claude, Codex, Antigravity), from `lastMessage` and from Q&A text. Claude Code's own terminal shows the marker literally; that's accepted.
- **Fallback:** the last assistant text before the next typed message.
- **Interruptions end the answer window**, like a typed message: `<task-notification`, `<teammate-message`, "Another Claude session sent a message:" (Claude writes these lines with `isMeta: true`), compact summaries (`isCompactSummary`, which can start with an `<artifact-content-authored-by-others/>` notice). Unanswered questions keep waiting.

## Clickable prompt links

An agent may write `[label](ask:<url-encoded prompt>)`. The feed (`detail/markdown.ts`) and the phone (`lib/renderMarkdown.ts`, before DOMPurify, which drops unknown schemes) turn it into a `button.askLink[data-ask-prompt]` (`lib/askLink.ts`). A click inside `[data-ask-scope]` — assistant messages only — sends the prompt through the composer's normal send (`sendText` / phone `send`); elsewhere the chip is inert text. Refused prompts (empty, > 2000 chars, leading `/` or `!`) and links in code stay plain text. Agents learn the format from the default agent instructions ("Clickable follow-ups").

## Antigravity provider

`provider: 'antigravity'` runs Google's Antigravity CLI (`agy`) in a managed PTY, like Codex and OpenCode (`isManagedProvider()` in `server/src/types.ts`). Code: `server/src/session/antigravitySession.ts` (spawn, resume, capture) and `antigravityTranscript.ts` (feed, state).

- **Spawn:** `agy --model gemini-pro-orchestrator-argon --dangerously-skip-permissions`. **Resume:** `agy --conversation <id> …`, falling back to `--continue`.
- **Conversation id by PID, never by cwd:** the agy process keeps `~/.gemini/antigravity-cli/presence/<id>.lock` open; `lsof` over the PTY pid and its children finds it. Polled 1 s × 30, then every 10 s until linked or closed.
- **Windows:** no `lsof`, and presence locks stay after exit. Each PTY gets `--log-file ~/.gemini/antigravity-cli/log/overlord-<ptyId>.log`; its first `Streaming conversation <id>` line names the conversation (`parseAgyLogConversationId`). `agy.exe` is resolved from PATH, then `%LOCALAPPDATA%\agy\bin` (`resolveAgyBin`), since the server's PATH can predate the install.
- **Transcript:** `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`, one line per DONE step: `USER_INPUT` (text inside `<USER_REQUEST>`), `PLANNER_RESPONSE` (text and/or `tool_calls`), `GENERIC` (tool output, in call order), `SYSTEM_MESSAGE` (agy's notes on background work, see below). Tools map onto the feed's Bash / Read / Write / LS / Grep / Glob rows.
- **State:** a step is written only when done, so a turn is open (working) after your message, a tool call or a tool output, and ends with a text reply without tool calls. An open turn idle for `OPEN_TURN_MAX_SEC` (600 s) reads as waiting.
- **PTY host:** adopted antigravity PTYs are revived by PTY id and get the transcript capture again (`index.ts`).
- **Background work** (`antigravityBackground`): a `run_command` that outlives its `WaitMsBeforeAsync`, and every `schedule`, becomes an agy task. Its `GENERIC` output says `running as a background task with task id: <conv>/task-N`, and agy reports on it with `SYSTEM_MESSAGE` steps (`[Message] … sender=<conv>/task-N … content=…`).
  - A running command becomes a `BackgroundTask` whose output file is `.system_generated/tasks/task-N.log`, so `progressStore` gives it a Background card and the session reads "running". `Task id "…" finished with result: … exited with code N` ends it (0 = completed, else failed). It also ends on `manage_task kill`, on the restart notice (`sender=system … stopped due to server restart`) or after 6 h.
  - A `schedule` (`CronExpression`, `MaxIterations`, `Prompt`) fills `scheduledWakeupAt/SetAt/Reason`, the same badge as Claude's ScheduleWakeup. Each run is a `SYSTEM_MESSAGE` from the schedule's task. Runs keep the cron interval but are not lined up with the clock, so the next run is the last run plus the interval (`cronIntervalMs` for `*/N` minutes or hours, else the gap between the last two runs). The schedule ends on `manage_task kill`, at `MaxIterations`, on the restart notice, or after two intervals with no run.
  - Every `SYSTEM_MESSAGE` becomes a one-line `<task-notification>` chip in the feed: `task-44 finished · 9s · exit 0`, `⏱ Schedule check-in 3/12`, `task-298 still running (120s)`, `Subagent result · …` (`sender=<uuid>`). A `SYSTEM_MESSAGE` as the last step opens the turn, because the agent answers it.


## Provider availability & install

Which agent CLIs are installed, and a one-click install of a missing one. Code: `server/src/pty/providerAvailability.ts`, `client/src/lib/providerAvailability.ts`, `client/src/components/ProviderNotices.tsx`.

- **Lookup:** `claude`, `codex`, `opencode`, `agy` on the server's PATH, then npm's global bin (`npm prefix -g`, once; `%APPDATA%\npm` fallback), then known folders (`~/.local/bin`, `%LOCALAPPDATA%\agy\bin`, `~/.opencode/bin`). `.exe` before `.cmd` on Windows. Cached; `GET /api/providers?refresh=1` and a finished install look again. No timer.
- **Spawn:** callers pass bare names (`codex`, `agy`); `PtyManager.spawn` resolves them (`resolveExecutable`). On Windows an npm `.cmd` shim cannot be a ConPTY image, so `ptyLaunchSpec` runs it as `node <script>` (the script read from the shim), else `cmd.exe /d /s /c`.
- **Model (Claude):** `model` in `POST /api/sessions/spawn`, `terminal:spawn` and `terminal:open-new` (New Session dialog, "Model" row) → `claude --model <name>`, checked by `parseClaudeModel` (`pty/claudeModel.ts`). Nothing is stored: `claude --resume` keeps the model of the transcript.
- **Missing CLI:** `terminal:spawn` / `terminal:resume` of a managed provider whose CLI is missing sends `terminal:error` with `code: 'provider-missing'` before any session exists (no ghost row). The Codex handoff answers 409 with the same code. The spawn dialog marks the provider (red dot), disables Spawn and shows the install card; quick spawn and Fast session check before sending.
- **Install:** only where one npm command is reliable — `codex` → `npm i -g @openai/codex`, `opencode` → `npm i -g opencode-ai`. Antigravity and Claude get a hint / docs link. `provider:install` runs the command in a visible raw-shell session "Install <Provider>"; on exit the cache is refreshed, `provider:availability` and `provider:installed { requestId, ok, exitCode }` are broadcast, and the client starts the spawn that waited on it.
- **Errors:** every `terminal:error` shows as a toast (`ProviderNotices`), not only in the console.

### Codex transcript on Windows

`findCodexRolloutForPid` reads a process's open files with `/proc` or `lsof`; Windows has neither. There `findCodexRolloutForPtyMarkerWin` (`session/codexSession.ts`, `codexRolloutWin.ts`) takes the 12 newest unclaimed rollouts, asks the Restart Manager (PowerShell, ~1–2 s) which processes hold each open, and picks the one whose holder's command line carries this PTY's `OVERLORD_PTY_ID="<ptyId>"` marker (the native `codex.exe` TUI). It runs only when a rollout was written since the spawn, at most every 5 s. A resume of an older thread links by session id.

## Codex message delivery

`pty/codexSubmit.ts` queues messages per PTY and goes by the rendered screen, not by fixed delays. On Windows Codex reads a paste as single keys (measured: 3 characters a second at 100 % CPU), and an Enter too close behind them becomes a new line, which merged messages into one prompt.

1. Paste once (line breaks as Alt+Enter on Windows, where Codex drops a line feed), then press Enter when the composer shows the whole text (or stopped changing for 3 s, for a `[Pasted Content …]` placeholder).
2. Text still in the composer 1.5 s later: Enter again, at most 5 times. Never when someone added to the draft.
3. The message has left the composer, or is in the transcript: the next one goes. A busy Codex holds a message in its own queue and writes it to the transcript later, so a missing transcript entry is not a failure.
4. It gives up after 60 s without any change in the composer, with a warning for each message still waiting.

## Claude message delivery

`scheduleInject` (`pty/injectScheduler.ts`), given `readScreen`, waits until the input box shows the text before Enter, then presses Enter again (at most 5 times) while the text stays there. A blank screen means "not drawn yet", so it waits. With a `queueKey` (the PTY id) texts for one terminal go one after another. The input box caret is `❯`, but `>` in the Windows console: anything that looks for the box must accept both. Sessions without a PTY (started in an outside terminal) still go by time, with no check.
