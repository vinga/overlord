# Overlord — Session Monitor

A command center for your AI coding agent sessions. Overlord runs and watches [Claude Code](https://claude.ai/code), Codex and OpenCode sessions, groups them into rooms by folder, and gives each session one panel: the conversation, an embedded terminal, its tasks, plans and links. Sessions survive a server restart and resume after a reboot.

## Features

- **Rooms are folders** — the sidebar lists one room per working folder, with its live sessions on top and inactive ones folded below. Star a session to pin it to a "Starred" room; move it to another room without touching its folder.
- **Session panel** — the conversation with markdown, diffs and tool calls; an embedded terminal; subagents; changed files; notes; plus a side column of pins (Jira tickets, PRs), your questions with their answers, and session notes.
- **Room panel** — the room's sessions, archive, files, notes, plans, and the agents' memory files, with the branch and PR alongside.
- **Talk to sessions** — composer with injection into the running terminal, inline permission prompts, voice input, and `/btw` quick questions.
- **Several agents** — Claude Code, Codex and OpenCode sessions side by side; continue a conversation with another agent.
- **Plans** — draft → active → done plans attached to a session, with status changes from the UI.
- **Persistence** — closed sessions stay in the archive and resume in place; live sessions resume after a reboot; an optional PTY host keeps terminals running across a server restart.
- **Background progress** — `ovr-watch` progress lines show as live cards above the composer at no token cost.
- **Title and summary** — one click generates a session title or summary from the transcript, without prompting the agent.
- **Phone** — a mobile shell (session list and conversation) for remote access over Tailscale.
- **`ovr` CLI** — pins, TODOs and room moves from inside a session.

## Your process, not ours

Overlord has no built-in task board and no fixed ticket-to-PR pipeline. Tasks live in your tracker (Jira, Linear, GitHub Issues). The delivery process (branch, implement, review, open the PR, fix CI and review comments) is driven by agent skills, so it is versioned with your other agent configuration and shared with your team, and you can change it without changing Overlord.

Overlord hosts that process and makes it visible: tickets and PRs pinned to the session, the room's branch and PR state, plans with their status, and progress cards from long-running steps.

## Quick Start

```bash
# Install dependencies
npm install
```
```bash
# Start both server and client
npm run dev
```

- **Client:** http://localhost:5173
- **Server / WebSocket:** http://localhost:3173

## Architecture

```
packages/
├── server/      Node.js + TypeScript + Express + ws + chokidar
├── client/      React 18 + TypeScript + Vite + CSS Modules
├── bridge/      Go binary — named-pipe relay for terminal injection
├── lazy-mcp/    Go shim — starts stdio MCP servers on first tool call
└── speech-mac/  Swift helper — macOS speech recognition
```

The server watches session files and transcripts, polls process liveness, and broadcasts a snapshot over WebSocket; the client renders the sidebar and panels from it. Details: [docs/architecture.md](docs/architecture.md) and [docs/session-lifecycle.md](docs/session-lifecycle.md).

## Docker

See [docs/docker.md](docs/docker.md) for running with Docker + Traefik reverse proxy.

## Tech Stack

**Server:** Node.js, TypeScript, Express, ws, chokidar, node-pty
**Client:** React 18, TypeScript, Vite, CSS Modules, xterm.js, marked
**Bridge / lazy MCP:** Go
**Speech:** Swift (macOS)

## License

MIT
