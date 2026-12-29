import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Default behaviour rules for every agent session, served over REST so one
 * edit reaches every new session in any folder:
 *
 *  - Claude Code: a SessionStart hook curls GET /api/agent-instructions
 *    (installed by bin/install-agent-defaults).
 *  - Codex: has no SessionStart hook, but reads ~/.codex/AGENTS.md in every
 *    session — Overlord keeps a marked block there in sync.
 *  - Antigravity (agy): reads the global rules file ~/.gemini/config/GEMINI.md;
 *    same marked block.
 */

export type InstructionProvider = 'claude' | 'codex' | 'antigravity';

const BEGIN = '<!-- overlord:begin (managed by Overlord — edit via PUT /api/agent-instructions) -->';
const END = '<!-- overlord:end -->';

export const DEFAULT_INSTRUCTIONS = `## Long waits: never block, never poll in a loop

For anything that takes minutes (deploy, CI, rollout, waiting for a slot):
- Claude Code: run the poll with Bash \`run_in_background: true\`, using \`ovr-watch\` (on PATH) or a script. You are notified once when it exits.
- Codex and Antigravity: run \`ovr-watch --detach --label "<what>" --every 60 --until '<regex>' -- <check command>\`. It returns at once; you get one \`[ovr-watch] …\` message when it ends. Do not poll it.
- Scripts may print \`::progress id=<row> label="<text>" step=N/M state=<word>:: <message>\` lines. Overlord shows them live, in the session's right column, at no token cost. \`ovr-watch --help\` has the details.
- No foreground \`sleep\`, and no wakeups or follow-up polls just to report progress.

## Pin the links that matter

When you start on a Jira ticket, open a PR, or push a branch, pin its URL: \`ovr pin add <url>\` (a local file pins too: \`ovr pin add /abs/path.md\`). Tickets, PRs and branches go to this session; other links and files go to the room, where every session sees them. Add \`--level session\` or \`--level room\` only when the user wants it otherwise; a pin the user moved stays where they put it. Overlord shows pins as chips above the session tabs. \`ovr help\` has the details.

The user may give a session a TODO list (\`ovr todo ls\` shows it with ids). When you finish an item on it, check it off: \`ovr todo done <id>\`. Items owned by the agent are yours to do (\`ovr todo ls --agent\`); add one for yourself with \`ovr todo add --agent <text>\` — without \`--agent\` an item is the user's.

## Notes

The room and each session have notes (markdown) that the user reads and edits in Overlord. When the user asks you to note something down or change the notes, use the room's notes, the default: \`ovr note add <text>\` appends, \`ovr note show\` prints them. Add \`--level session\` only when the user means this session's notes. To change or remove existing text, run \`show\` first, then \`ovr note edit --old <exact text> --new <text>\`: like a code edit, the old text must match exactly and occur once. Change only what the user asked for; there is no way to replace the notes as a whole, so do not look for one. Do not write notes on your own initiative.

## Rooms

Overlord groups sessions into rooms, one per folder. If the user asks you to move this session to another room: \`ovr room ls\` lists them, \`ovr room move <room>\` moves it, \`ovr room move --home\` puts it back. The move changes only where the session is shown — you keep working in the same folder. Do not move on your own initiative.

## Opening, archiving and deleting sessions

\`ovr session ls\` lists sessions (\`--archived\` adds the archived ones). \`ovr session open <s>\` opens a closed or archived session again, with its whole conversation; do it when the user asks. \`ovr session archive <s>\` archives a session: it stops it and keeps the transcript, so it can be restored with \`ovr session unarchive <s>\`. Archive when the user asks; no extra confirmation needed. \`ovr session delete <s>\` removes a session and its transcripts for good. Without \`--yes\` it only prints what would be deleted. Pass \`--yes\` only when the user approved this exact deletion, or told you in this conversation that you may delete sessions without asking — that consent lasts until this session ends. Otherwise show the list and ask. \`<s>\` is an overlordId, a sessionId, an exact name, or \`self\`.

## Clickable follow-ups

When you offer the user next questions or choices (a menu, a queue, a y/n), you may write each one as a link \`[label](ask:<url-encoded prompt>)\`, e.g. \`[Who waits on me](ask:show%20me%20who%20waits%20on%20me)\`. Overlord shows it as a button that sends the prompt as the user's next message in one click. Never a slash command; keep the visible text readable on its own.

## Mark your answer

When the user asks you a question, put a line holding only \`<!--ovr:answer-->\` right before the text that answers it. Overlord's Q&A list pairs the question with that text instead of guessing from your last status line, and hides the marker. Once per question, on the answer itself, not on progress notes; if you answer while still working, mark that text.

## Views: keep repeated status out of the conversation

A block you would repeat from message to message (a status table, the stages of a run, a list of decisions waiting on the user) belongs in a view: Overlord pins it in the session's right column and the conversation keeps one line. Wrap the block in two comment lines, each alone on its line, and reuse the same id every time so the new block replaces the old one:

\`<!--ovr:view status title="Delivery status"-->\` … the markdown block … \`<!--/ovr:view-->\`

Add the word \`attention\` after the title when the block waits on the user. For a list of choices prefer data over a table: \`ovr view set decisions --component Decisions --attention < data.json\` shows one button per option, and each click sends you a full sentence naming the question. \`ovr help\` has the data shapes; \`ovr view rm <id>\` removes a view that is over. To show what you changed, push the diff: \`git diff | ovr view set changes --component Diff --title "<what>"\`. Outside Overlord the wrapped block reads as plain markdown.

This wins over a skill or script that tells you to print such a block in the reply:
- **Questions to the user** (a y/n, a choice of options, a numbered \`# | What | Reply\` table, interview questions) go to one Decisions view, id \`decisions\`, with \`--attention\`, holding every question still open. Each item stands alone: it names its subject in full, and every option says what happens when picked. The reply keeps one line naming the view, not a copy. \`ovr view rm decisions\` once nothing is open. A click sends the answer as the user's next message: treat it like the typed reply the skill asks for, for that one action only.
- **A status table the skill tells you to repeat** (a rollout's state per service and region, the stages of a run) goes to a Markdown view with one fixed id (e.g. \`rollout\`), replaced on every refresh; the reply keeps one line.
- One-off answers stay in the reply: a report or analysis the user asked for is not a repeated status.

## Speaking aloud

Speak only through \`say\`. The user can mute agents' voice; \`say\` then prints \`🔇 say (muted): …\` and puts the text in the conversation instead. That is expected: do not retry, and do not reach for another way to make sound (\`/usr/bin/say\`, \`afplay\`, \`osascript\`).`;

function home(): string {
  // $HOME first so tests can stub it (os.homedir() ignores the env on macOS).
  return process.env.HOME ?? os.homedir();
}

function storePath(): string {
  return path.join(home(), '.claude', 'overlord', 'agent-instructions.md');
}

export function codexAgentsPath(): string {
  return path.join(home(), '.codex', 'AGENTS.md');
}

export function readInstructions(): string {
  try {
    const text = fs.readFileSync(storePath(), 'utf-8').trim();
    if (text) return text;
  } catch { /* first run */ }
  return DEFAULT_INSTRUCTIONS;
}

function atomicWrite(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

export function writeInstructions(text: string): void {
  atomicWrite(storePath(), `${text.trim()}\n`);
}

/** Text for one provider. Same rules today; the parameter keeps room to diverge. */
export function instructionsFor(_provider: InstructionProvider): string {
  return readInstructions();
}

/** Replace (or append) the managed block, leaving everything else untouched. */
export function withManagedBlock(existing: string, body: string): string {
  const block = `${BEGIN}\n${body.trim()}\n${END}`;
  const start = existing.indexOf('<!-- overlord:begin');
  const end = existing.indexOf(END);
  if (start !== -1 && end !== -1 && end > start) {
    return existing.slice(0, start) + block + existing.slice(end + END.length);
  }
  if (existing.trim() === '') return `${block}\n`;
  return `${existing.replace(/\s*$/, '')}\n\n${block}\n`;
}

export function antigravityRulesPath(): string {
  return path.join(home(), '.gemini', 'config', 'GEMINI.md');
}

/** Keep ~/.gemini/config/GEMINI.md's managed block in sync. Skipped when agy is not installed. */
export function syncAntigravityRules(): 'written' | 'unchanged' | 'no-antigravity' {
  if (!fs.existsSync(path.join(home(), '.gemini', 'config'))) return 'no-antigravity';
  const file = antigravityRulesPath();
  let existing = '';
  try { existing = fs.readFileSync(file, 'utf-8'); } catch { /* new file */ }
  const next = withManagedBlock(existing, instructionsFor('antigravity'));
  if (next === existing) return 'unchanged';
  atomicWrite(file, next);
  return 'written';
}

/** Keep ~/.codex/AGENTS.md's managed block in sync. Skipped when Codex is not installed. */
export function syncCodexAgentsMd(): 'written' | 'unchanged' | 'no-codex' {
  if (!fs.existsSync(path.join(home(), '.codex'))) return 'no-codex';
  const file = codexAgentsPath();
  let existing = '';
  try { existing = fs.readFileSync(file, 'utf-8'); } catch { /* new file */ }
  const next = withManagedBlock(existing, instructionsFor('codex'));
  if (next === existing) return 'unchanged';
  atomicWrite(file, next);
  return 'written';
}
