---
name: restart-server
description: "Restart the Overlord dev servers (server 3173, optionally client 5173) with bin/ovr-restart. Use after editing packages/server code or when a port is stuck."
---

# Restart Overlord Dev Servers

Restarts the **server** (port 3173) and optionally the **client** (port 5173).
Use this when a port is stuck or you need to reset in-memory state.
Code changes require a manual restart (tsx watch removed). Vite HMR still handles client changes.

**IMPORTANT:** Only kill processes bound to ports 3173/5173 — do NOT kill all node processes, as that destroys active Claude sessions.

**IMPORTANT:** After running the restart commands, the server is up and ready. Do NOT re-run or re-attempt any tool call that was pending before the restart — the restart itself is the complete action. Just report the result and move on.

## Health check (use this to verify, not `lsof -i :3173`)

**Gotcha:** `lsof -i :3173` prints the port as `hbci` (its IANA service name) on macOS, so grepping for `:3173` in the output misses it. Always pass `-P` (disables port-name resolution) or just hit the HTTP endpoint.

```bash
# Reliable: HTTP probe — returns 200 when server is healthy
curl -sS -o /dev/null -w "server:%{http_code}\n" http://localhost:3173/api/info

# Reliable: numeric port listing
lsof -nP -iTCP:3173 -sTCP:LISTEN
lsof -nP -iTCP:5173 -sTCP:LISTEN
```

Treat `server:200` as the single source of truth. Bridge `ENOENT` spam in the log from stale pipes is normal and does NOT mean the server failed to start — check for `Overlord server listening on http://localhost:3173` in the log instead.

## macOS, Linux and Windows (Git Bash)

Run the one script — do not copy it, inline it, or write a variant:

```bash
bin/ovr-restart            # server only (3173); Vite keeps running
bin/ovr-restart --client   # also the client (vite.config / VITE_* changes)
```

It prints the result's first line:

- `server:200` — the server this restart started answers.
- `server:fail` — it did not answer within 60 s. The result file has the last lines of its output.
- `server:other` — port 3173 answers, but not from this restart's server (someone else restarted meanwhile).

Each attempt's own server output is kept in `/tmp/overlord-restarts/` (last 10), so a tool that
truncates `/tmp/overlord-server.log` cannot erase why an attempt failed.

- **It survives the server's death.** Stopping the server kills every embedded PTY and its whole
  process tree, so the script hands the work to a copy of itself in a new session (reparented to
  launchd). If you are an embedded session, your shell dies mid-wait: expected. The restart still
  finishes and writes `/tmp/overlord-restart-result.txt`. You are auto-resumed; read that file then.
- **It refuses a second restart** (exit 3) while one is running or within 90 s of the last one.
  Sessions come back two at a time, and another stop mid-way interrupts that. Wait and retry;
  `--force` is for the user, not for agents.
- **Batch your server changes** and restart once. Every restart closes and resumes every session.
- **Need something after the restart** (a measurement, a check)? Run it as a separate step once
  `server:200` is in the result file — do not fold it into a private restart script.
- Logs are appended: `/tmp/overlord-server.log`, `/tmp/overlord-client.log`, each restart starting
  at a `==== restart <date> ====` line.

## Windows

Same script, run from Git Bash: `bin/ovr-restart` / `bin/ovr-restart --client`. Do not kill
ports by hand and start the server from your own shell — in an embedded session that shell dies
with the server and the start line never runs. The script detaches through WMI instead
(`Win32_Process.Create`, outside the server's process tree). Windows has no SIGTERM, so the old
server is force-killed (`taskkill /F /T`) and sessions come back from the `live-pty.json`
heartbeat. `/tmp` here is Git Bash's temp folder (`cygpath -w /tmp` shows where).

The user's own launcher, outside agents: `overlord` (`overlord.bat` / `bin/ovr-start.mjs`) stops
whatever listens on 3173/5173 and starts both, no cooldown — do not use it from an agent; it skips
the cooldown and the `server:200` attribution.
