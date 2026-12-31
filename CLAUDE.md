# CLAUDE.md

## Project

**Overlord — Session Monitor** — command center for Claude Code, Codex and OpenCode sessions. Sidebar: one room per folder (`cwd`, or `roomCwd` after a move), live sessions on top, inactive folded below, plus a virtual "Starred" room. Main area: the session panel (`DetailPanel`) or the room panel (`RoomPanel`), each with a context column. The old office grid of desk cards survives only behind `VITE_OVERLORD_ROOM_GRID`.

## UI Standard

Target: Linear / Vercel / Raycast polish. Inter (sans-serif), not monospace, for readable text. Proper spacing, hierarchy, contrast. After any client change: screenshot via Chrome DevTools MCP at `http://localhost:5173`, evaluate, fix before declaring done.

## Commands

```bash
npm run dev                              # server + client
npm run dev --workspace=packages/server  # server only (port 3173, WS same)
npm run dev --workspace=packages/client  # client only (port 5173)
npm run build                            # production
```

## Architecture

```
packages/
├── server/   Node.js + TypeScript + Express + ws + chokidar
│   └── src/{session,pty,ai,api}/
├── client/   React 18 + TypeScript + Vite + CSS Modules
│   └── src/{hooks,components}/
└── bridge/   Go binary — named-pipe relay for terminal injection
```

**Data flow:** `SessionWatcher` → `TranscriptReader` (jsonl tail) + `ProcessChecker` (PID poll) → `StateManager` → `OfficeSnapshot` broadcast via WebSocket → client renders office grid.

**Key files:**
- `server/src/session/stateManager.ts` — central state, snapshot broadcast
- `server/src/session/feedMerge.ts`, `titleRules.ts` — stateManager's pure helpers (feed/ticket/PR merges, title rules)
- `server/src/api/wsHandler.ts` — all WebSocket message handling
- `server/src/pty/injectScheduler.ts` — `scheduleInject()` / `shouldUseExtraEnter()`
- `client/src/components/DetailPanel.tsx` — chat UI, activity feed, terminal embed
- `client/src/components/detail/` — DetailPanel's parts: `FeedSegments`, `ToolEntry`, `questions`, `markdown` (linkify), status and nav parts
- `client/src/hooks/useTerminal.ts` — PTY lifecycle hook

Deep dives: `docs/architecture.md`, `docs/session-lifecycle.md`.

**Background progress:** `bin/ovr-watch` prints `::progress …::` markers; `progressStore` tails background-task output files (Claude) or takes them over `POST /api/progress` (Codex, `OVERLORD_PTY_ID`) into cards in the feed and the session's "Background" view (right column), zero tokens. Default agent rules: `GET /api/agent-instructions` → Claude `SessionStart` hook / Codex `~/.codex/AGENTS.md` block / Antigravity `~/.gemini/config/GEMINI.md` block. See `docs/architecture.md#background-progress`.

**Cleanup:** Settings → General → Cleanup and the room Archive / Plans tabs bulk-archive or delete items older than N days; manual, previewed, no timer. See `docs/session-lifecycle.md` ("Archive: last opened & bulk delete").

**Trim by age:** session menu "Clear older than 7 / 30 days" → `POST /api/sessions/:id/conversation-trim` stops the session, backs the transcript up, cuts the older turns out and the client resumes it; Claude only, manual. See `docs/session-lifecycle.md` ("Trimming a conversation by age").

**PTY host (optional):** `persistentPtys` → terminals live in `ptyd` (`server/src/ptyd/`), so a server restart keeps sessions running. See `docs/session-lifecycle.md` ("PTY host").

**Pins:** `bin/ovr pin add <url> [--level room|session]` → `/api/pins` (`api/pinRoutes.ts`); each pin shows a Room / Session tag, click moves it; links, files, notes default to the room, the rest to the session. Ticket/PR pins lead the session's `jiraKeys`/`prRefs` (one header bar); room pins in room view. See `docs/architecture.md#pins`.

**Step groups:** `bin/ovr todo steps <group> --title T < items.json` → `PUT /api/todos/group` → a script's checklist as a read-only, collapsible card in the session's Views (room panel: a `TodoGroup` row in TODO). See `docs/architecture.md#step-groups`.

**Views:** `bin/ovr view set <id> --component Decisions|Stages|Markdown|Diff < data` or a `<!--ovr:view id-->` block in an agent message → `PUT /api/views` / `syncMessageViews` → a keyed, collapsible panel in the session's right column (`ViewStack`, also home of the built-in step-group and Background cards); decision clicks send a prompt; `Session.viewAttention` → count pill on the session row. `bin/ovr-status-hook` (`~/.claude/PLANS/.hooks/status-changed`) turns a script's status block into the `delivery` + `for-you` views and one line in the conversation. See `docs/architecture.md#views`.

**Session admin:** `bin/ovr session ls|open|archive|unarchive|delete <id|name|self>` → `/api/sessions/find`, `/api/sessions/admin/*` (`api/sessionAdminRoutes.ts`); delete is a dry run without `--yes`, which agents pass only with the user's consent in that conversation. See `docs/architecture.md#session-admin-from-ovr`.

**Moving sessions between rooms:** `bin/ovr room move <room>` / session menu → `POST /api/sessions/room` sets `OverlordSession.roomCwd` — display only, the process stays in `cwd`. Room-scoped code reads `sessionRoomCwd(rec)`, not `rec.cwd`. See `docs/architecture.md#moving-sessions-between-rooms`.

**Session worktrees:** a worktree the session created (`git worktree add`, `EnterWorktree`) is detected from its transcript, confirmed on disk → `Session.worktrees` → badge + folder switch in Files. A session running in a worktree is shown in the room of the repo's main folder (`homeRoomCwd()`, setting `groupWorktrees`, default ON). See `docs/architecture.md#session-worktrees`.

**Notes from agents:** `bin/ovr note show|add|edit [--level room|session]` → `/api/note` (`api/agentNoteRoutes.ts`); default the room's notes (room config `description`). No whole-text replace; each write is backed up. See `docs/architecture.md#notes-from-agents`.

**Remote access (phone):** `tailscale serve --bg "http://[::1]:5173"` + hostname in `~/.claude/overlord/remote-hosts`; never `funnel`. See `docs/architecture.md#remote-access`.

**Mobile shell:** viewport ≤ 820 px mounts `packages/client/src/mobile/` (session list + conversation); `?desktop=1` / `?mobile=1` force a shell. Room and session order are shared across devices via `GlobalSettings`. See `docs/architecture.md#mobile-shell`, `#shared-room-order`.

**Starred sessions:** `OverlordSession.starred` via `PUT /api/sessions/:id/star`; listed in a virtual "Starred" room above the chips (desktop + phone) and still in their own room. See `docs/architecture.md#starred-sessions`.

**Prompt links:** agent markdown `[label](ask:<prompt>)` → chip in assistant messages; click sends the prompt at once (`client/src/lib/askLink.ts`). See `docs/architecture.md#clickable-prompt-links`.

**Antigravity provider:** `agy` (Gemini 4 Argon) as a managed PTY provider; conversation id from the process's open `presence/<id>.lock`, feed from its `transcript_full.jsonl`. See `docs/architecture.md#antigravity-provider`.

**Q&A answers:** agents mark an answer with a `<!--ovr:answer-->` line (default agent rule); `questionIndex` prefers it, falls back to the last text, and stops at task notifications / other-session messages. Marker stripped in the feed (`session/answerMarker.ts`). See `docs/architecture.md#qa-answers`.

**Shared agent config:** `CLAUDE.md` + `.claude/skills` are read by Codex and Antigravity too: boot sets Codex's `CLAUDE.md` fallback and global skill links; a codex/agy spawn links `.agents/skills` and an always-on rule including `CLAUDE.md`, git-excluded. `ovr agents status|unlink`. See `docs/architecture.md#shared-agent-config`.

**Provider CLIs:** `GET /api/providers` (`pty/providerAvailability.ts`) finds claude/codex/opencode/agy; a missing one → `terminal:error` `provider-missing`, spawn dialog card, one-click `npm i -g` in an "Install <Provider>" shell (`provider:install`). Windows Codex transcript: Restart Manager + `OVERLORD_PTY_ID` marker. See `docs/architecture.md#provider-availability--install`.

**Title & summary aside:** composer menu "Generate a title" / "Summarize" → `POST /api/sessions/:id/side-task` → hidden `claude -p` on a transcript excerpt; result renames the session or adds a `summary` feed card. Agent never prompted. See `docs/architecture.md#title--summary-aside`.

**Automatic title:** New Session checkbox "Title from the first N words" → `GlobalSettings.autoTitle` / `autoTitleWords` → `OverlordSession.autoTitleWords` until the first message names the session (`stateManager.applyAutoTitle`). See `docs/architecture.md#automatic-title-from-the-first-words`.

## Bridge Binary

Source: `packages/bridge/` (Go). Binary resolved via `getBridgePath()` in `packages/server/src/pty/pipeInjector.ts` → **`bridge/overlord-bridge`** at project root.

After any Go change:
```bash
cd packages/bridge && go build -o overlord-bridge . && cp overlord-bridge ../../bridge/overlord-bridge
```

## Lazy MCP Shim

Source: `packages/lazy-mcp/` (Go). Binary: `packages/lazy-mcp/overlord-lazy-mcp` (gitignored), resolved by `getLazyMcpBinaryPath()` in `packages/server/src/pty/lazyMcp.ts`. After any Go change: `cd packages/lazy-mcp && go test ./... && go build -o overlord-lazy-mcp .` See `docs/architecture.md#lazy-mcp`.

## macOS Speech Helper

Source: `packages/speech-mac/main.swift` (Swift). Binary: `packages/speech-mac/overlord-speech` (gitignored), resolved by `getSpeechHelperPath()` in `packages/server/src/speech/macSpeech.ts`. Build: `packages/speech-mac/build.sh`. Check a language: `overlord-speech --selftest pl-PL`. See `docs/architecture.md#macos-speech`.

## Session Matching Rules

**NEVER use CWD-based matching** — multiple sessions share the same CWD. Instead:
- **Name markers** in `--name` flags (e.g. `___OVR:ptyId`, `___BRG:marker`)
- **PID matching** when spawner knows child PID — also the first `{pid}.json`, written before `name` (`stateManager.setPtyPidLookup`)
- **sessionId matching** (e.g. `pendingPtyByResumeId`) when target sessionId is known

**Pending resume is marker-keyed**, not cwd-keyed (`stateManager.trackPendingResumeByMarker(ptyId, resumeSessionId)`). Cwd-keyed loses the target on the second concurrent resume. Both keys still exist — marker first, cwd fallback.

## Session Lifecycle

See `docs/session-lifecycle.md` for lineage/persistence, boot hydration & purge, PTY liveness, auto-resume, /clear detection. Highlights:

- `OverlordSession` is the single source of truth for `color`, `proposedName`, `intent`, `gitBranch`, `sessionType`. No second cache.
- `OverlordSession.lastActivity` is seed-only — use transcript mtime for freshness.
- Boot hydrates every active record into `this.sessions` (no transcript gate). Purge skips hydrated ovrIds.
- `Session.ptyAlive` (server truth) > client-side `isPty` for "attached" UI.
- /clear detection: 4 PID-based paths only. Do NOT add new ones.
- Auto-resume needs a live-set record: `live-at-shutdown.json` (clean stop) or the `live-pty.json` 15s heartbeat (reboot / kill -9). Keep the `SIGHUP` handler in `index.ts` — without it a computer restart resumes nothing.

## Plan-Driven Development

Manage plans via the `overlord-plans` skill (REST to `/api/plans`). Flow: draft → paste full body in chat → user approves → status `active` → implement → status `done`. Never code before approval. Paste the full plan body, not a link.

**Required when:** refactor touches > 2 files, any persistence or schema change, any auto-scheduled job, anything user-visible after restart. Small single-file bug fixes: skip the plan.

## Independence & Self-Testing

Never ask the user to test something you can test yourself. Only ask when verification requires human judgment. If port 5173 or 3173 is not running — start it with `npm run dev`. Do not ask.

## Agent Usage

Delegate to subagents whenever independent work parallelizes. Prefer parallel tool calls.

## Destructive Operations

- File deletions (`fs.unlinkSync`, `sessionStore.remove`, `rm -rf`): if count > 5 OR touches `~/.claude/overlord/overlord-sessions/` AND count > 0, dry-run first and print the list before deleting. Wait for explicit user approval.
- Auto-jobs that delete data must default to OFF. Enable via explicit toggle (env var, settings flag, or CLAUDE.md-documented manual invocation). No `setTimeout(destructiveFn, 30s)` on boot.
- Cross-check freshness against a second source (transcript mtime, not `lastActivity`).

## Background Jobs (env toggles)

- `OVERLORD_ARCHIVE_PR_REFRESH` (default ON; set `0`/`false` to disable): hourly REST refresh of PR state for archived/closed rooms only, non-MERGED entries only. Live rooms already poll on the 15-min TTL. Non-destructive (records into `prHistoryStore`); kill switch exists for perf-sensitive machines. See `stateManager.refreshArchivedPrs` / `selectArchivedPrTargets`.

- `OVERLORD_AUTO_FETCH` (default ON; set `0`/`false` to disable): an open session or room panel asks for one `git fetch` of its folder when the last fetch is over 1 h old (`POST /api/git/fetch` `auto`). No server timer, fetch only — nothing is pulled. The ↻ button beside the branch fetches at any time. See `docs/architecture.md#branch-sync--fetch`.

- `OVERLORD_PROGRESS_NOTIFY` (default: Codex and Antigravity sessions; `1`/`true` all providers, `0`/`false` none): when a pushed progress card (`ovr-watch` over `POST /api/progress`) ends, inject one `[ovr-watch] …` line into its session once it is idle — their stand-in for Claude's task-notification. See `session/progressNotify.ts`.

- `OVERLORD_AUTO_TRUST_FOLDERS` (default OFF; set `1`/`true` to enable): before each claude PTY spawn, sets `projects[cwd].hasTrustDialogAccepted` in `~/.claude.json` so a new folder skips the trust dialog. Best-effort — a racing write from a running claude can drop it. See `pty/folderTrust.ts`.

- `lazyMcp` setting (default OFF; Settings → Integrations → MCP Servers; `OVERLORD_LAZY_MCP=0` forces off): claude spawns get `--mcp-config` pointing stdio MCP servers (default `chrome-devtools`) at the lazy shim — real server starts on first tool call. No timer; `/api/lazy-mcp` runs one `ps` per request. See `docs/architecture.md#lazy-mcp`.

## Client Feature Flags (Vite env)

Declared in `packages/client/src/config/featureFlags.ts`. Vite bakes these in — a change needs a **client restart**, not just a reload.

- `VITE_OVERLORD_ROOM_PREFIX` (default OFF; set `1`/`true` to enable): per-room session name prefix. When off, the `prefix…` input in the room spawn dialog is hidden, no prefix is prepended to spawned names, and `useRoomPrefix` makes no `/api/room-config` request. The server still stores and returns the `prefix` field, so saved values return unchanged when the flag is turned back on.
- `VITE_OVERLORD_LIGHT_ANIMATIONS` (default ON; set `0`/`false` to disable): GPU-friendly busy pulses (static glow, animate only `transform`/`opacity`). Off restores the original `box-shadow` animations exactly — light rules are scoped under `:root[data-light-anim]`, set in `main.tsx`.
- `VITE_OVERLORD_ROOM_GRID` (default OFF; set `1` to enable): the legacy multi-room grid. Off, the session and room panels fill the office under its header (`.panelFill`), each with a context column right of its tabs (`SessionContextPanel`; room: sessions, branch, PR, pins), and the room panel has no ×.

## Interrupts

When the user sends a message mid-tool-call, finish the in-flight call only if it's a read. For writes/destructive actions, stop, re-read the latest user message, confirm before continuing.

## Options & Restarts

- When the user picks an option by number/letter, implement THAT option. If you deviate, say so before coding.
- Server code changes (`packages/server/**`) do NOT hot-reload — `tsx watch` was removed. After editing any `packages/server/**` file, restart with `bin/ovr-restart` (the `restart-server` skill) yourself before asking the user to verify — never a hand-written kill/start script; it refuses within 90 s of the last restart, so batch changes. Do not tell the user to restart manually unless they opted out. Do not claim a server feature "works" until restart returns `server:200`.
- Before editing any file that shows a `<system-reminder>` "was modified" notice, re-read it.

## React Render Hygiene

New derived arrays/objects in render bodies of `DetailPanel.tsx`, `Office.tsx`, `Room.tsx` must be `useMemo`'d on the underlying snapshot reference. These re-render every WebSocket tick; an unmemoized `.filter()` / `.map()` breaks downstream memoization and the UI stutters. If the transform is a no-op in the common case, preflight-scan and return the original reference.

## Guidelines

- **CLAUDE.md = index only.** Verbose stable content → `docs/`. Link from here.
- **One truth per rule.** Rule in global `~/.claude/CLAUDE.md` → not repeated here.
- **Concrete over vague.** Every constraint: number, path, or exact string.
- **Rules must be followed or removed.** A violated rule is noise.
- **Memory = surprises only.** Not what `git log` answers — non-obvious decisions only.
- **Platform-guard or remove.** OS-specific blocks must match `uname` or be deleted.
