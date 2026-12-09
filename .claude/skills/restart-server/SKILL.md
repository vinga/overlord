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

## macOS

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

```bash
# Kill ONLY processes on ports 3173 and 5173 (not all node processes!)
powershell -Command "
  @(3173, 5173) | ForEach-Object {
    \$port = \$_
    Get-NetTCPConnection -LocalPort \$port -State Listen -ErrorAction SilentlyContinue |
      Where-Object { \$_.OwningProcess -gt 0 } |
      ForEach-Object { Stop-Process -Id \$_.OwningProcess -Force -ErrorAction SilentlyContinue }
  }
  Write-Host 'Ports cleared'
"

sleep 2

# Start server (no watch — won't auto-restart on file changes)
cd C:/projekty/overlord && npm run dev --workspace=packages/server > C:/tmp/overlord-server.log 2>&1 &

sleep 1

# Start client (Vite HMR handles client changes automatically)
cd C:/projekty/overlord/packages/client && C:/projekty/overlord/node_modules/.bin/vite.cmd > C:/tmp/overlord-client.log 2>&1 &

sleep 4
echo "Server: http://localhost:3173  |  Client: http://localhost:5173"
echo "Logs: C:/tmp/overlord-server.log and C:/tmp/overlord-client.log"
```
