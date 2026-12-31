# Session Lifecycle: Lineage, Hydration, PTY Liveness

## Lineage & Persistence

**Single source of truth for lineage-scoped fields = `OverlordSession` (one `{ovrId}.json`).**

- `color` lives on `OverlordSession.color`. No separate `colors.json`, no `colorOverrides` map. Read via `stateManager.sessionColorByOvrId(ovrId)`; write via `setSessionColor()` which calls `sessionStore.patch`.
- `proposedName`, `intent`, `gitBranch`, `sessionType` similarly canonical on OverlordSession; `Session.*` copies are derived at snapshot time.
- Don't add a second cache. `getSnapshot()` previously re-derived color every build — that band-aid was removed after the refactor.

**`OverlordSession.lastActivity` is NOT a freshness signal.** Seeded once on create, never updated. For "is this session alive", use the transcript file's mtime (`findTranscriptPath` + `fs.statSync`).

**Transcript shadow store.** Claude externally deletes `.jsonl` files (notably after `/clear`). Every transcript Overlord observes is hard-linked into `~/.claude/overlord/transcripts/<ovrId>/<sid>.jsonl` via `ensureShadow()` in `transcriptShadow.ts`. Hard links share the inode, so when Claude unlinks the canonical path the data stays alive under our shadow until `sessionStore.remove(ovrId)` calls `removeShadowDir`. `findTranscriptPath` / `findTranscriptPathAnywhere` fall back to the shadow lookup (sid → ovrId via `sessionStore.getBySessionId`). Link points: `attachSession`, `ensureFromLive`, `rehydrateFromSessionStore`, plus a boot backfill loop in `hydrateAllActiveSessions`.

## Boot Hydration & Purge

- `hydrateAllActiveSessions()` loads every non-archived OverlordSession into `this.sessions` as closed on boot, so the user sees every room/session from disk without interacting first.
- **No transcript gate on hydrate.** Every active OverlordSession record is hydrated on boot regardless of whether `findTranscriptPath` resolves. `/clear` (and other external tooling) can delete the lineage's current `.jsonl` out from under us; dropping the record would destroy linked artifacts (plans, colors, titles) with no recovery. `rehydrateFromSessionStore` tolerates a missing transcript. Since all records hydrate into `this.sessions`, the purge's "skip hydrated ovrIds" rule means nothing is auto-deleted.
- `getSnapshot()` also surfaces configured rooms (`~/.claude/overlord/rooms/*.config.json`) even if zero sessions are hydrated for that cwd — via `listConfiguredRoomSlugs()` + reverse slug lookup through sessionStore.
- `purgeStaleOverlordSessionFiles()` runs 30s after boot, then daily. Deletes records whose transcripts are missing or older than 2 days — **but only when the ovrId is not hydrated into `this.sessions`**. Since boot hydrates every active record with a transcript, only truly orphaned records (hydration failed) drop. Do not revive cwd-keyed or `lastActivity`-based purges.
- **`.tmp` sweep.** `sessionStore.loadAll()` unlinks any leftover `*.tmp` in `active/` and `archive/` dirs before loading — crashed `atomic-write` calls leave these behind and they get mistaken for live records by casual inspection.

## Archive: last opened & bulk delete

- `OverlordSession.archive.lastOpenedAt` (ISO, optional) is stamped by `archiveManager.markOpened()` when an archived transcript is viewed (`GET /api/archive/:sessionId/transcript`) or cloned (`clone-prepare`), at most once per hour. Hover stats and search do not stamp.
- The Archive tab's "Older than N days · Delete K" (`BulkPurge`, `selectOldArchives` in `client/src/lib/olderThan.ts`) deletes sessions whose `max(archivedAt, lastOpenedAt)` is older than N days. Notes are never selected. Manual only, two-step confirm; it calls `DELETE /api/archive/:sessionId` per session. No timer.
- **Global cleanup** (Settings → General → Cleanup, `client/src/components/CleanupSettings.tsx`): the same two deletes across every room, plus "Archive old sessions". Its candidates come from `GET /api/cleanup/stale-sessions?days=N` (`selectStaleSessions` in `server/src/session/staleSessions.ts`): `closed`, no live PTY, not a note, transcript mtime older than N days; unknown age is never selected. Each action previews the list per room before a second click runs it, through the existing per-item endpoints (archive 2 at a time). Manual only.
- **Delete all inactive:** the "⋯" / right-click menu on a room's Inactive group (`InactiveMenu`, desktop) deletes the closed, ungrouped sessions listed there. It shows their names before the second click; a session resumed or filed under a group meanwhile is skipped. Closed sessions in named groups are never touched.
- Archiving or deleting a `closed` session never signals its recorded pid — the process is gone and the pid may have been reused.

## Close / archive when it finishes

Close or Archive on a session that is `working` / `thinking` asks first (`StopWhileWorkingDialog`,
`lib/stopRequest.ts`; desktop and phone): **now**, **when it finishes**, or cancel. Idle and
waiting sessions close or archive at once, as before. "When it finishes" stores
`OverlordSession.pendingStop { action, at }` (`PUT /api/sessions/:id/pending-stop`, `null`
cancels); the header shows "Closes / Archives when done ✕", the sidebar row a ⏻. A 2 s check in
`apiRoutes` over records with a request (`session/pendingStop.ts`) runs it once the session is
not working for 2 checks in a row — `waiting` flickers between tool calls — through the same
paths as a click (`api/closeSession.ts`, `archiveSession`). The field is cleared before the stop
runs, on a direct close / archive, and when the session is already closed. It survives a restart.
A session waiting on a question or permission counts as finished.

## Sending text into a session: the Enter is checked

Every PTY inject (`POST /api/sessions/:id/inject`, the composer, the spawn prompt, `ovr-watch` pings) writes the text, then a separate `\r` (`pty/injectScheduler.ts`). A busy TUI sometimes takes that `\r` as part of a long paste, and the message stays in the input box as `[Pasted text …]`. `confirmSubmit` reads the rendered screen 0.8, 1.6 and 3 s after the submit; if the box still holds the injected text (its placeholder, or its first 40 characters), it presses Enter again, at most twice. Text the user typed in the box is left alone. Agents sending to other sessions need no Enter of their own.

## PTY Liveness in Snapshots

- `sessionType: 'embedded'` on `OverlordSession` is **persisted** and outlives a server restart, but the corresponding PTY (tracked only in the in-memory `ovrToPty` map in `index.ts`) does NOT. After restart, every embedded record is PTY-less until the user re-spawns one.
- Snapshots carry `Session.ptyAlive: boolean` for embedded sessions. Stamped by `stateManager.setHasLivePtyFn(...)` which `index.ts` wires to `ovrToPty.get(ovrId) && ptyManager.has(ptyId)`. Use `ptyAlive` (server truth) over client-side `isPty` (only true after the current client opened a PTY) when gating "attached" UI.
- The PID poll never closes a session whose PTY is live: on Windows a `tasklist` run takes 2-4 s, so its list can predate a resume. The PTY's exit closes it.
- Injection guard: `wsHandler.ts` refuses `terminal:send` on embedded sessions with no live PTY — CGEvent can't reach a node-pty child, so the alternative is a misleading "Accessibility" error. Surfacing this as an error is correct; the client should display "Resume in new PTY" instead.
- **Orphaned `claude --resume` from prior boot.** A claude child from a previous server run holds the `~/.claude/sessions/{pid}.json` lock for its sessionId; reparented to launchd (ppid=1) after the server died. `terminal:resume` would otherwise fail with claude exiting immediately on lock collision. `findExistingClaudeResumePid` in `wsHandler.ts` classifies it as `killable` when ppid===server.pid OR the process command line carries our `___OVR:` / `___BRG:` marker — both cases are SIGTERM'd (escalating to SIGKILL after 2s) before respawning. Foreign claude processes without our marker are refused with an actionable kill-pid message.

## Auto-Resume After Restart

Gated on `autoResumeOnRestart` (settings) or `OVERLORD_AUTO_RESUME=1`; fired once on the first client WebSocket connection (`wsHandler.ts`), not at boot, so the user is connected to receive the resumed terminals' output. `autoResumePtySessions` only resumes sessions named by a **live-set record** — `getPtySessionsToResume()` alone returns every closed embedded session ever, which would spawn a claude per stale card. Two records exist, both under `~/.claude/overlord/`:

1. **`live-at-shutdown.json`** — written by `shutdown()` (SIGTERM / SIGINT / **SIGHUP**) as the *first* step, before any `await`. The flushes that follow can be out-raced by a logout/restart grace period, and a lost capture means nothing resumes. It is a **durable queue, not a read-once file**: boot reads it without deleting (`readLiveAtShutdown`), `persistResumeQueue` rewrites it as *live now + still waiting* after every resumed session, and it is deleted only when the queue has drained (or at boot when auto-resume is off). A server that dies again before resuming — a second restart mid-boot, `kill -9` — therefore leaves the remainder on disk for the next boot; deleting on read used to lose every session in that case. At shutdown the capture is the live PTY set **plus** the previous capture's sessions that auto-resume has not brought back yet (`pendingResumeEntries` → `mergeForShutdown`): the queue runs 2 at a time, so a restart mid-resume would otherwise keep only the sessions already back. A carried entry keeps its original `capturedAt` and is dropped after 24h; a session whose resume failed is not carried.
2. **`live-pty.json`** — a 15s heartbeat mirror of `ovrToPty` (+ each PTY child's pid), rewritten on change and otherwise mtime-touched — the age guard reads mtime as "server last alive", so an unchanged set must not go stale overnight. Covers the deaths where `shutdown()` never runs: computer restart, panic, `kill -9`. Merged with record 1 on every boot (after an unclean death mid-queue, record 1 holds the sessions still waiting and the heartbeat the ones already back), and only trusted when **all three** guards in `consumeLivePtyFallback()` pass: non-empty entries; younger than 24h; and either written before the current OS boot (`mtime < now - os.uptime()`, so every child it names is gone) or every recorded pid is dead. A rejected heartbeat is still consumed, so it can't be retried next boot.

**Orphans on Windows** (`reapPreviousInstanceWindows` in `bootReaper.ts`, before anything looks at the sessions). When only the server process dies, its terminals close by themselves, but 3-12 s later; a server started within that time saw them alive and dropped the whole resume set. Now, for recorded pids that are still alive, one PowerShell query decides each: started after the last heartbeat → another program took the number, its session counts as dead; the process that spawned it still runs → left alone; carries `___OVR:` → `taskkill /T`; anything else (Codex, Antigravity, unreadable) → never killed, only waited for, 15 s at most. No recorded pid alive (every `ovr-restart`) → no query, no wait. `OVERLORD_BOOT_REAP=0` turns it off.

**Order:** 2 at a time; the sessions you typed in most recently come first (`orderByRecency` → `lastTypedMessageAt`: the newest `user` line in the last 1 MB of the transcript that is not a tool result or a `<…>` harness line), then the rest by transcript mtime. Codex/opencode: mtime only.

A resumed Claude session is linked and shown live **as soon as its PTY is spawned**, not when claude reports in (10 s and more for a long conversation), and `terminal:resume` attaches to a live PTY instead of spawning (`attachToLivePty`). Before that, a Resume click during the load started a second `claude --resume` on the same transcript.

At boot `SessionWatcher.start()` skips every `{pid}.json` whose process is gone (Windows restarts force-kill the PTYs and leave the files). Registered, those sessions looked live until the first process poll, and auto-resume, which takes closed ones only, passed them over.

A clean shutdown deletes the heartbeat, so after one the merge is a no-op. Node's default action for SIGHUP is instant death; **do not remove the SIGHUP handler**, it is the whole reason a computer restart resumes at all (a closing terminal hangs up the controlling tty).

## PTY host: sessions that survive a server restart

Optional, `settings.persistentPtys` (Settings → General → Startup & Resume; `OVERLORD_PTYD=1|0` overrides), read at server start. Off, terminals are children of the server as above.

On, the terminals live in the **PTY host** (`server/src/ptyd/host.ts`): a detached process (own session, ignores SIGTERM/SIGHUP/SIGINT) that runs the same `PtyManager` and talks JSON lines over `~/.claude/overlord/ptyd.sock` (`ptyd/protocol.ts`). The server uses `RemotePtyManager` (`ptyd/remotePtyManager.ts`) — same surface and events as `PtyManager`, so the rest of the server does not know — and starts the host when the socket does not answer. Log: `/tmp/overlord-ptyd.log`.

- **Mapping survives:** `ovrToPty` is an `OvrToPtyMap` whose `set` also tells the host the PTY's ovrId (`owner`), before or after the spawn.
- **Restart:** `shutdown()` leaves the sessions (`killAll` is a no-op). At boot the host's `hello` lists its PTYs (`adopted`): `index.ts` maps them back, replays each one's last 512 KB into the screen grid (created at the PTY's size), and nudges a redraw (resize rows−1, then back) 1.5 s later. Their pids are passed to `reapPreviousInstance(keepPids)`, and their ovrIds are filtered out of the auto-resume queue.
- **Host lost** (crash, `ovr ptyd stop`): every live PTY gets an `exit`; before those, `host-lost` saves the live set to `live-at-shutdown.json`, so auto-resume brings them back on the next server start (which also starts a new host).
- **Turning it off:** the next start finds the host socket and sends `stop` (`stopStrayHost`), so its sessions do not run on unseen; auto-resume resumes them in-process.
- **Windows:** the address is a named pipe, one per user profile (`\\.\pipe\overlord-ptyd-<hash>`); the host answers only after `auth` with the key in `~/.claude/overlord/ptyd.key`. The WMI service starts it (`windowsHost.ts` → `hostMain.ts`), because `ovr-restart` kills the server's whole process tree, detached children included. WMI passes no environment: it goes through `ptyd-env-*.json`, deleted as the host reads it. A second host finds the pipe taken and exits. `stop` kills the sessions' process trees first. Log: `%TEMP%\overlord-ptyd.log`.
- **Code changes:** the host keeps the code it started with (`codeVersion()` = hash of host, protocol and `ptyManager`). `GET /api/ptyd` reports `hostOutdated`; only stopping the host (which ends the sessions) updates it.
- `ovr ptyd status|stop`, `GET /api/ptyd`, `POST /api/ptyd/stop`.

## /clear Detection

`/clear` creates new transcript + sessionId; PID stays the same; `{pid}.json` updates in-place. Detection uses **only PID-based mechanisms** (spec: `specs/clear-detection-simplification.md`):

1. **Live** (`sessionEventHandlers.ts`): `changed` event, PID matches, different sessionId → `transferSessionState()`
2. **Periodic** (`transcriptWatcher.ts`, 3s): stale transcript → re-read `{pid}.json`, detect mismatch
3. **Startup** (`stateManager.detectClearOnStartup()`): compare stored sessionId vs `{pid}.json` after watcher starts
4. **UI-injected** (`transcriptWatcher.ts`): explicit pending clear via `consumePendingClearReplacement()`

**Do NOT add** new /clear detection paths. CWD matching, transcript scanning, orphan scans, bridge marker suffix — all removed (raced and caused cascading bugs). Fix existing 4 paths instead.

## Working vs waiting: read from the turn

A Claude session's `working` / `waiting` comes from where its transcript stands in the turn (`session/turnState.ts`), not from how long the file has been quiet.

- Claude Code records the boundaries: an assistant entry has `stop_reason: "tool_use"` while the turn continues and `"end_turn"` (or another terminal reason) when it ends, followed by a `system` entry with subtype `turn_duration`.
- `scanTurn()` finds the last entry that belongs to the conversation. Bookkeeping entries (`api-request`, `attachment`, `mode`, …), sidechain entries and `isMeta` user entries are stepped over — taking whichever entry was written last made a running turn read as idle.
- `turnPhase()`: `ended` → `waiting` at once; `open` (a tool call is out, a tool result or the user's message is waiting for the model) → `working` with no timer; `unknown` (no `stop_reason`, local commands, compaction summaries) → the old age-based rules.
- Unchanged: `AskUserQuestion`, the permission heuristic for a pending non-long-running tool outside bypass mode, and the screen-based permission check.
- Dead turns: an open turn with no transcript write for `OPEN_TURN_MAX_SEC` (600 s) reads as `waiting`. And an open turn older than the process (`turnOpenSince` < `raw.startedAt`) is ignored in `addOrUpdate` — a session killed mid-turn and resumed starts idle.
- Codex and OpenCode keep their own path.

Replaying real transcripts line by line, the raw state changed 711 times under the old rule and 65 times under this one (32 turns).

## Trimming a conversation by age

Session menu → **Clear older than 7 days** / **Clear older than 30 days** (Claude sessions only; not notes, shells or archived ones). Unlike **Clear** (`/clear`, everything), it cuts only the turns older than the window out of the transcript, so the agent stops seeing them. Manual, one click, no timer.

- **Routes** (`api/conversationTrimRoutes.ts`): `GET /api/sessions/:id/conversation-trim?days=7|30` previews (`turnsRemoved`, `turnsKept`, `keptHasCompactSummary`); `POST` with `{days}` does it. The menu fetches both previews when it opens and greys an item out when nothing is older ("nothing"), when everything is ("all of it" — use Clear), or while the agent works ("busy").
- **Order of a trim** (`session/transcriptTrim.ts`): refuse while `working`/`thinking` → stop the PTY (a running claude holds its context in memory; trimming the file under it changes nothing) → wait up to 5 s for the pid to exit → copy the transcript to `~/.claude/overlord/transcript-backups/{ovrId}/{sessionId}.jsonl` → rewrite it in place → drop cached transcript state. The reply carries `wasLive`; the client then sends its usual `terminal:resume`. A closed session is trimmed and stays closed. A live session outside an Overlord terminal (bridge, external) is refused: close it first.
- **Where the cut lands:** on the first real user prompt inside the window — never on a tool result, a command echo or a compact summary — so `tool_use`/`tool_result` pairs stay whole. That prompt becomes the chain root (`parentUuid: null`). The `queue-operation` / `api-request-route` lines right before it stay with it.
- **Request diagnostics** (`api-request`, `api-request-blob`, `api-request-shape`) are dropped from the kept part too: they hold rendered request text, old turns included, and claude resumes without them.
- **Backup:** one per session; the next trim of that session replaces it. Restore by hand: close the session, copy the backup over the transcript, resume. Nothing deletes backups automatically.
- **`/compact` caveat:** a summary that stays in the kept part still carries what it summarised. The agent forgets for certain only what is older than the last compaction inside the cut; the preview flags it (`keptHasCompactSummary`, shown in the item's tooltip).
- **Not touched:** earlier transcripts of the lineage (before a `/clear`), subagent transcripts, Codex / Antigravity / OpenCode sessions.
- **Client:** after a trim the tab drops its cached older pages and retained items for that session (`CONVERSATION_TRIMMED_EVENT`, `lib/conversationTrim.ts`). Another open tab or the phone keeps showing the cut turns until it reloads or switches session.

**Resume race this depends on.** A killed claude leaves `~/.claude/sessions/{pid}.json` behind; the `claude --resume` that replaces it writes its own file and then unlinks the stale one. Both name the same sessionId, so the watcher used to report `removed` for the session the new process had just taken over — dropping its PTY link and marking it closed whenever no later `changed` event repaired it. `takeRemovedSessionId` (`sessionWatcher.ts`) reports a removal only when no other pid file carries that sessionId.

## Continue with another agent

The session's `⋯` menu on its desk card and conversation header offers **Continue with…** → **Claude · Subscription**, **Claude · API**, **Codex**, or **Antigravity**. This creates and selects a new session in the source working directory, in the same room and session group as the source. The source agent is left in its current state. `POST /api/sessions/:sessionId/continue` accepts `provider: "claude" | "codex" | "antigravity"` and, for Claude, `claudeAuthMode: "subscription" | "api"` (subscription by default).

The target gets a short startup prompt pointing to a private handoff directory under `~/.claude/overlord/handoffs/`. It contains context (recent activity, intent, session notes, pins) and a full transcript copy, so clearing or deleting the original conversation cannot destroy the handoff. The recent feed is an excerpt; the agent can read the transcript for older context and complete tool results. `continuedFrom` records the source Overlord id without merging provider lineages.

Claude billing is selected explicitly. Set `OVERLORD_ANTHROPIC_API_KEY` in the **server's environment** and restart the server to enable the API choice; `ANTHROPIC_API_KEY` is also accepted. Alternatively, save the key alone in `~/.claude/overlord/anthropic-api-key` with mode `0600` (or set `OVERLORD_ANTHROPIC_API_KEY_FILE` to another file). The file is read at launch, so changing it requires no server restart. `GET /api/claude-auth` exposes only whether a key is configured. The dedicated key is removed from ordinary child environments and injected as `ANTHROPIC_API_KEY` only into an explicitly selected API process. Subscription launches remove competing provider and token environment variables, keeping the saved Claude login. Claude CLI may ask to approve an API key on first use. No logout, automatic fallback, or automatic retry with different billing is performed. `claudeAuthMode` persists on the new Overlord session and is restored by the PTY manager for `--resume` launches, including boot resume. Shared Claude settings, such as an explicitly configured API key helper, remain under the user's control.

**Take over from…** in the same menu is the reverse: pick a room, then a session in it (or search all rooms), and the current session continues that session's work. The message is sent at once, with no draft to review; a closed session is resumed with it as the first message, passed as a CLI argument so it cannot race the TUI's start. The source session is left as it is. The message is short (over 512 bytes it would arrive as a paste); the rules for the agent are in the handoff file's `instructions`. A session with a permission dialog or question on screen is refused (409), because typed text would answer the dialog. Route: `POST /api/sessions/:sessionId/take-over` with `sourceSessionId`.

**Merge conversation…** in the same session menu prepares source context for any chosen existing agent conversation, including closed sessions and sessions in other rooms. The picker searches by name, provider, room and folder. The target opens with a context message appended to its existing draft; the user reviews and sends it (resuming first if needed). Native CLI histories and files are retained. Context import is directional and does not merge git branches or switch the target's working directory or billing mode. Pending context is durable in browser local storage and is consumed once by the target composer. Routes: `GET /api/sessions/:sessionId/merge-targets`, `POST /api/sessions/:sessionId/merge` with `targetSessionId`.


Codex transcript capture uses the PTY process's open rollout file (`lsof` on macOS, `/proc/<pid>/fd` on Linux), or an already-known provider session id. It does not select the newest file in the project folder: concurrent/resumed workers can otherwise claim each other's conversations. Ambiguous process handles are retried rather than guessed.

## Read markers and session context

A read marker stores `reviewMessageKey`, a hash of the newest readable conversation message (role, timestamp and text). PTY redraws, status input, mtime changes and temporary working/waiting transitions during resume do not clear it. New conversation content clears it, including a new reply while the final state remains waiting. Existing read markers acquire a message key on their next transcript read. Explicitly marking a session unread still clears the marker.

The Tickets & PRs context tab has its own add button for Ticket and PR, using the existing session pin API. Tickets accept a full URL or a Jira key when the Jira base URL is configured. PRs accept a full URL or `owner/repo#123`. The selected kind is saved explicitly. The Claude header and Details show the session's persisted explicit billing choice; older sessions without one show “Not recorded” in Details.
