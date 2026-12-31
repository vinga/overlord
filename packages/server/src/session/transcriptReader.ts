import * as fs from 'fs';
import { readLinesBefore } from './linesBefore.js';
import * as path from 'path';
import * as os from 'os';
import type { WorkerState, Subagent, ActivityItem, PendingQuestion, PendingQuestionSet, ActiveMonitor, BackgroundTask } from '../types.js';
import { sessionStore } from './sessionStore.js';
import { shadowPathFor } from './transcriptShadow.js';
import { globalSettingsStore } from './globalSettingsStore.js';
import { parsePrUrl, prRefKey } from '../git/prRef.js';
import { parseGitPushOutput } from '../git/pushRef.js';
import { compactWorktreeEvents, isFailedWorktreeAdd, toNativePath, worktreeEventsFromCommand, worktreePathFromToolResult, type WorktreeEvent } from '../git/worktrees.js';
import { codexExecCommands, codexOutputText, summarizeCodexExec } from './codexExecSummary.js';
import { scanTurn, turnPhase, turnOpenSince, OPEN_TURN_MAX_SEC } from './turnState.js';
import { isAntigravityTranscriptPath } from './antigravitySession.js';
import { antigravityBackground, antigravityFeed, antigravityPendingQuestion, antigravityTurnOpen, parseAntigravityLines } from './antigravityTranscript.js';
import { stripAnswerMarker } from './answerMarker.js';

const JIRA_MAX_KEYS = 5;

function getJiraProjectRegex(): RegExp | null {
  const raw = globalSettingsStore.get().jiraProjects;
  if (!raw) return null;
  const tokens = raw
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => /^[A-Z][A-Z0-9]{1,9}$/.test(s));
  if (tokens.length === 0) return null;
  // One alternation matched anywhere in the line, e.g. /\b(PROJ|CORE|API)-(\d{1,6})\b/g
  return new RegExp(String.raw`\b(${tokens.join('|')})-(\d{1,6})\b`, 'g');
}

/**
 * Walk last30 transcript JSONL lines once and return two text slices:
 *
 *   `user` — non-meta user text only. What a JIRA key or a slash-command name
 *            must come from (see the narrow-scan rationale below).
 *   `wide` — the same user text plus assistant text and tool_result output.
 *            What a PR *URL* may come from: `https://host/o/r/pull/819` is a
 *            concrete artifact, not a passing mention, and it is overwhelmingly
 *            printed by `gh pr create` / `gh pr view` (a tool_result) or
 *            reported by the assistant — almost never typed by the user. The
 *            ambiguity that forces the JIRA scan to stay narrow simply doesn't
 *            exist for a full URL.
 *
 * Both slices exclude `isMeta` user messages and tool_use *input* — skill-doc
 * expansions carry example ticket keys and PR links, and a Read of a doc is not
 * intent.
 *
 * One pass, because this runs on every transcript poll and tool_result blocks
 * are the largest thing in the file — a second JSON.parse sweep is not free.
 *
 * The `user` slice keeps only text segments where a JIRA reference would be
 * intentional:
 *   - non-meta user text content, including `<command-args>` carried inline in
 *     the plain user string of a slash-command invocation
 *
 * Scans ONLY user-authored text. Assistant text blocks are deliberately NOT
 * scanned: the model frequently *mentions* a ticket in prose — often to dismiss
 * it ("a different ticket CORE-2279 — irrelevant") — and the raw regex has no
 * notion of negation, so assistant prose was a major source of over-eager chips.
 * Tickets the user actually works on appear in their own messages / command args.
 *
 * Excludes tool_use input (file paths and skill-doc slugs cause false positives,
 * e.g. a Read of pr-start/SKILL.md picking up "CORE-2099-composer-integration"),
 * tool_result content, thinking blocks, system events.
 *
 * Also excludes `isMeta` user messages: these are slash-command / skill-body
 * expansions injected by the harness (e.g. the full /pr-start or /jira skill doc),
 * which carry example ticket IDs and curl payloads with related-issue links —
 * a major source of over-eager chips. The real command invocation (and its
 * `<command-args>` ticket) is a plain, non-meta user message and is kept.
 *
 *   `created` — JIRA keys from issue-create responses in tool_result output
 *            (see JIRA_CREATE_RESPONSE). A session that files a ticket owns it,
 *            even though the user never typed the key.
 *
 *   `prCreates` / `pushes` — output of shell calls that ran `gh pr create` /
 *            `git push`, paired to their call by tool-use id (Claude) or
 *            call_id (Codex). A PR this session opened, or a branch it pushed,
 *            is its own work rather than a mention.
 */
export function gatherScanSegments(last30: string[]) {
  return scanRecords(parseRecords(last30));
}

function* parseRecords(lines: string[]): Generator<object> {
  for (const line of lines) {
    if (!line) continue;
    try {
      const record = JSON.parse(line);
      if (record && typeof record === 'object') yield record;
    } catch { /* Partial or malformed JSONL record. */ }
  }
}

function scanRecords(records: Iterable<object>): {
  user: string[]; wide: string[]; created: string[]; prCreates: string[]; pushes: string[]; worktrees: WorktreeEvent[];
} {
  const user: string[] = [];
  const wide: string[] = [];
  const created: string[] = [];
  const prCreates: string[] = [];
  const pushes: string[] = [];
  const shellCalls = new Map<string, 'pr' | 'push'>();
  // Folders worked in, and worktrees created — an `add` counts once its result is in.
  const worktrees: WorktreeEvent[] = [];
  const worktreeAdds = new Map<string, WorktreeEvent[]>();
  const enterWorktreeCalls = new Set<string>();
  let codexCwd: string | undefined;
  const noteWorktreeCommand = (id: unknown, command: unknown, cwd: string | undefined) => {
    if (typeof command !== 'string') return;
    const events = worktreeEventsFromCommand(command, cwd);
    if (events.length === 0) return;
    if (typeof id === 'string' && events.some(e => e.added)) worktreeAdds.set(id, [...(worktreeAdds.get(id) ?? []), ...events]);
    else worktrees.push(...events.filter(e => !e.added));
  };
  const takeWorktreeOutput = (id: unknown, texts: () => string[]) => {
    if (typeof id !== 'string') return;
    const adds = worktreeAdds.get(id);
    if (adds) worktrees.push(...(texts().some(isFailedWorktreeAdd) ? adds.filter(e => !e.added) : adds));
    if (enterWorktreeCalls.has(id)) {
      for (const text of texts()) {
        const entered = worktreePathFromToolResult(text);
        if (entered) worktrees.push({ path: entered, added: true });
      }
    }
  };
  const noteShellCall = (id: unknown, command: unknown) => {
    if (typeof id !== 'string' || typeof command !== 'string') return;
    if (GH_PR_CREATE.test(command)) shellCalls.set(id, 'pr');
    else if (GIT_PUSH.test(command)) shellCalls.set(id, 'push');
  };
  const takeShellOutput = (id: unknown, texts: string[]) => {
    const kind = typeof id === 'string' ? shellCalls.get(id) : undefined;
    if (!kind) return;
    (kind === 'pr' ? prCreates : pushes).push(...texts);
  };
  for (const record of records) {
    const parsed = record as {
      type?: string; isMeta?: boolean; isSidechain?: boolean; cwd?: string; message?: { content?: unknown };
      payload?: { type?: string; call_id?: unknown; arguments?: unknown; input?: unknown; output?: unknown; cwd?: unknown };
    };
    if (parsed.type === 'turn_context' || parsed.type === 'session_meta') {
      if (typeof parsed.payload?.cwd === 'string') codexCwd = parsed.payload.cwd;
      continue;
    }
    if (parsed.type === 'response_item') {
      // Codex: the command sits in the call's JSON-encoded arguments.
      const p = parsed.payload;
      if (p?.type === 'function_call') {
        noteShellCall(p.call_id, p.arguments);
        const shell = codexShellCall(p.arguments);
        if (shell) noteWorktreeCommand(p.call_id, shell.command, shell.workdir ?? codexCwd);
      } else if (p?.type === 'custom_tool_call') {
        for (const { command, workdir } of codexExecCommands(p.input)) noteWorktreeCommand(p.call_id, command, workdir ?? codexCwd);
      } else if (p?.type === 'custom_tool_call_output') {
        takeWorktreeOutput(p.call_id, () => [codexOutputText(p.output).text]);
      } else if (p?.type === 'function_call_output') {
        const out = typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? '');
        takeShellOutput(p.call_id, [out]);
        takeWorktreeOutput(p.call_id, () => [out]);
      }
      continue;
    }
    if (parsed.type === 'user') {
      if (parsed.isMeta === true) continue;
      const c = parsed.message?.content;
      if (typeof c === 'string') {
        user.push(c);
        wide.push(c);
      } else if (Array.isArray(c)) {
        for (const block of c as Array<{ type?: string; text?: string; content?: unknown; tool_use_id?: unknown }>) {
          if (block.type === 'text' && typeof block.text === 'string') {
            user.push(block.text);
            wide.push(block.text);
          } else if (block.type === 'tool_result') {
            // wide-only: `gh pr create` prints the PR URL here
            const from = wide.length;
            pushToolResultText(block.content, wide);
            for (let i = from; i < wide.length; i++) pushCreatedJiraKeys(wide[i], created);
            takeShellOutput(block.tool_use_id, wide.slice(from));
            takeWorktreeOutput(block.tool_use_id, () => wide.slice(from));
          }
        }
      }
    } else if (parsed.type === 'assistant') {
      // wide-only — assistant prose is a major source of over-eager JIRA chips
      // (see doc above) but is a legitimate source of PR links.
      const c = parsed.message?.content;
      if (typeof c === 'string') {
        wide.push(c);
      } else if (Array.isArray(c)) {
        for (const block of c as Array<{ type?: string; text?: string; id?: unknown; name?: string; input?: { command?: unknown; file_path?: unknown } }>) {
          if (block.type === 'text' && typeof block.text === 'string') wide.push(block.text);
          // tool_use input is never scanned, only remembered to classify its result
          else if (block.type === 'tool_use') {
            noteShellCall(block.id, block.input?.command);
            // A subagent's worktree is its own, not the session's.
            if (parsed.isSidechain) continue;
            if (block.name === 'EnterWorktree' && typeof block.id === 'string') enterWorktreeCalls.add(block.id);
            else if (block.name === 'Edit' || block.name === 'Write' || block.name === 'MultiEdit') {
              const file = typeof block.input?.file_path === 'string' ? toNativePath(block.input.file_path, parsed.cwd ?? null) : null;
              if (file) worktrees.push({ path: file });
            } else noteWorktreeCommand(block.id, block.input?.command, parsed.cwd);
          }
        }
      }
    }
  }
  return { user, wide, created, prCreates, pushes, worktrees: compactWorktreeEvents(worktrees) };
}

/** Codex shell call arguments: `{command: ["bash","-lc","…"], workdir}` or `{cmd: "…", workdir}`. */
function codexShellCall(args: unknown): { command: string; workdir?: string } | null {
  if (typeof args !== 'string' || !/worktree|cd |-C /.test(args)) return null;
  try {
    const a = JSON.parse(args) as { command?: unknown; cmd?: unknown; workdir?: unknown };
    const raw = a.command ?? a.cmd;
    const command = Array.isArray(raw) ? raw[raw.length - 1] : raw;
    if (typeof command !== 'string') return null;
    return { command, workdir: typeof a.workdir === 'string' ? a.workdir : undefined };
  } catch { return null; }
}

// `gh pr create`, or its REST stand-in `gh api repos/o/r/pulls -X POST`.
const GH_PR_CREATE = /\bgh\s+pr\s+create\b|\bgh\s+api\b[^\n]*\/pulls(?=[\s'"]|$)[^\n]*(?:-X|--method)\s+POST\b/;
const GIT_PUSH = /\bgit\s+(?:-C\s+\S+\s+)?push\b/;

/**
 * Jira's POST /issue response: `{"id":"150408","key":"BACKEND-2728","self":".../rest/api/3/issue/150408"}`
 * (also each entry of a bulk create's `issues` array). Field order is the
 * discriminator: GET /issue and search results serialize `self` *before* `key`,
 * so reading or listing a ticket does not count as creating it.
 */
const JIRA_CREATE_RESPONSE =
  /\{\s*"id"\s*:\s*"\d+"\s*,\s*"key"\s*:\s*"([A-Z][A-Z0-9]{1,9}-\d{1,6})"\s*,\s*"self"\s*:\s*"[^"]*\/rest\/api\/\d+\/issue\/\d+"/g;

function pushCreatedJiraKeys(text: string, out: string[]): void {
  if (!text.includes('"key"')) return;
  for (const m of text.matchAll(JIRA_CREATE_RESPONSE)) out.push(m[1]);
}

/** tool_result `content` is either a plain string or a block array. */
function pushToolResultText(content: unknown, out: string[]): void {
  if (typeof content === 'string') {
    out.push(content);
    return;
  }
  if (!Array.isArray(content)) return;
  for (const block of content as Array<{ type?: string; text?: string }>) {
    if (block?.type === 'text' && typeof block.text === 'string') out.push(block.text);
  }
}

/**
 * Extract JIRA ticket keys whose project prefix is in the configured allowlist.
 * Returns empty when no allowlist is set — chips are opt-in.
 * - First-occurrence order, de-duplicated, capped at JIRA_MAX_KEYS.
 */
export function extractJiraKeys(segments: string[], projectRegex: RegExp | null): string[] {
  if (!projectRegex) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const segment of segments) {
    if (!segment || segment.length < 4) continue;
    projectRegex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = projectRegex.exec(segment)) !== null) {
      const key = `${m[1]}-${m[2]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(key);
      if (out.length >= JIRA_MAX_KEYS) return out;
    }
  }
  return out;
}

const PR_REFS_MAX = 5;
const URL_SWEEP = /https?:\/\/[^\s<>"'`\\)]+/g;

/**
 * Extract pull-request refs (`owner/repo#number`) from the wide scan slice.
 *
 * Last-occurrence wins, unlike extractJiraKeys' first-occurrence rule: in a long
 * session the PR you're on is the one most recently printed, so when the cap
 * bites we keep the newest mentions. The returned list is chronological
 * (oldest → newest) so it merges stably with the persisted list.
 */
export function extractPrRefs(segments: string[]): string[] {
  const found: string[] = [];
  for (const segment of segments) {
    if (!segment || !segment.includes('/pull/')) continue;
    URL_SWEEP.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = URL_SWEEP.exec(segment)) !== null) {
      const ref = parsePrUrl(m[0]);
      if (ref) found.push(ref);
    }
  }
  if (found.length === 0) return [];
  const seen = new Set<string>();
  const newestFirst: string[] = [];
  for (let i = found.length - 1; i >= 0; i--) {
    const key = prRefKey(found[i]);
    if (seen.has(key)) continue;
    seen.add(key);
    newestFirst.push(found[i]);
    if (newestFirst.length >= PR_REFS_MAX) break;
  }
  return newestFirst.reverse();
}

const SKILLS_USED_MAX = 12;
// Built-in commands that aren't skills. Everything else arriving as a
// <command-name> invocation is assumed to be a skill/workflow command.
const IGNORED_COMMANDS = new Set([
  'compact', 'clear', 'exit', 'login', 'logout', 'resume',
  'status', 'model', 'help', 'cost', 'doctor',
]);

/**
 * Extract skill/command names from slash-command invocations. Reuses the
 * `user` segments from gatherScanSegments: the real invocation is a plain, non-meta
 * user message whose content STARTS with the command tags (either
 * `<command-name>` first or `<command-message>` first). Anchoring to the
 * segment start is load-bearing: user prose (e.g. compaction summaries) can
 * quote `<command-name>` tags mid-text and must not count as an invocation.
 * First-occurrence order, de-duplicated, capped at SKILLS_USED_MAX.
 */
const COMMAND_INVOCATION_RE =
  /^\s*(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\/([a-z0-9:_-]+)<\/command-name>/i;

export function extractSkillsUsed(segments: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const segment of segments) {
    if (!segment) continue;
    const m = COMMAND_INVOCATION_RE.exec(segment);
    if (!m) continue;
    const name = m[1].toLowerCase();
    if (IGNORED_COMMANDS.has(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= SKILLS_USED_MAX) break;
  }
  return out;
}

/**
 * Messages relayed from a Claude Code teammate arrive wrapped:
 *   <teammate-message teammate_id="team-lead">\n…body…\n</teammate-message>
 *
 * The wrapper is transport, not content. It must never reach a display name
 * (it eats the whole 50-char budget), an intent prompt (Haiku ends up
 * summarizing XML), or a markdown renderer — `marked` passes it through as a
 * raw HTML block and the browser turns it into an unknown custom element,
 * swallowing the markdown inside.
 */
const TEAMMATE_MESSAGE_RE =
  /^\s*<teammate-message\s+teammate_id="([^"]+)"\s*>([\s\S]*?)<\/teammate-message>\s*$/;
/** Same shape, close tag missing — a tail-truncated or still-streaming entry. */
const TEAMMATE_MESSAGE_OPEN_RE =
  /^\s*<teammate-message\s+teammate_id="([^"]+)"\s*>([\s\S]*)$/;

export function parseTeammateMessage(text: string): { teammateId: string; body: string } | null {
  const m = TEAMMATE_MESSAGE_RE.exec(text) ?? TEAMMATE_MESSAGE_OPEN_RE.exec(text);
  if (!m) return null;
  return { teammateId: m[1], body: m[2].trim() };
}

/** The message body with any teammate wrapper stripped. Non-teammate text is returned as-is. */
export function unwrapTeammateMessage(text: string): string {
  const parsed = parseTeammateMessage(text);
  return parsed ? parsed.body : text;
}

/**
 * Model-invoked skills: the assistant calls the `Skill` tool (input.skill) or
 * `SlashCommand` tool (input.command) without the user ever typing a slash, so
 * these never appear as `<command-name>` user entries.
 *
 * Sidechain (subagent) entries are skipped — a skill a subagent loads belongs to
 * that subagent, not to this session's chip list.
 */
export function extractSkillToolUses(last30: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of last30) {
    if (!line || !line.includes('tool_use')) continue;
    let parsed: { type?: string; isSidechain?: boolean; message?: { content?: unknown } };
    try { parsed = JSON.parse(line) as typeof parsed; } catch { continue; }
    if (parsed.type !== 'assistant' || parsed.isSidechain === true) continue;
    const content = parsed.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<{ type?: string; name?: string; input?: { skill?: string; command?: string } }>) {
      if (block.type !== 'tool_use') continue;
      let raw: string | undefined;
      if (block.name === 'Skill') raw = block.input?.skill;
      else if (block.name === 'SlashCommand') raw = block.input?.command;
      if (typeof raw !== 'string') continue;
      const name = raw.trim().split(/\s+/)[0].replace(/^\//, '').toLowerCase();
      if (!name || IGNORED_COMMANDS.has(name) || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
      if (out.length >= SKILLS_USED_MAX) return out;
    }
  }
  return out;
}

/** First-occurrence union of skill-name lists, capped at SKILLS_USED_MAX. */
export function unionSkillNames(...lists: string[][]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const name of list) {
      if (seen.has(name)) continue;
      seen.add(name);
      out.push(name);
      if (out.length >= SKILLS_USED_MAX) return out;
    }
  }
  return out;
}

interface TranscriptCache {
  mtimeMs: number;
  fileSize: number;
  fileModifiedMs: number; // raw mtime for age calculation
  lastCheckedAt: number; // wall-clock time of last stat() call
  /** Which state-determination branch to use when re-evaluating from time alone */
  stateHint: 'tool_use' | 'ask_user_question' | 'assistant_text' | 'tool_result' | 'user_input' | 'none' | 'codex_reasoning'
    /** The transcript itself says the turn is over / still running — see turnState.ts.
     *  Neither is timed, apart from the dead-turn cap on an open one. */
    | 'turn_ended' | 'turn_open';
  result: ReturnType<typeof readTranscriptState>;
  dirty: boolean; // set by markDirty() when chokidar fires
  // Incremental-tail state (claude path only). parsedTailLines is exactly what
  // readFileTail() last returned; parsedUpToBytes is the byte offset through which
  // COMPLETE lines have been consumed (== fileSize when the file ended on a newline).
  // On an append-only grow these let us read just the new bytes instead of
  // re-parsing the whole multi-MB tail window every 3s poll.
  parsedTailLines?: string[];
  parsedUpToBytes?: number;
  /** Codex path: the decoded tail, see readCodexRecords. */
  codexRecords?: object[];
  /** Pending `Bash(run_in_background: true)` commands, keyed by tool_use id.
   *  Sticky across parses: a background command can outlive the tail window, so
   *  entries are carried forward and dropped only on an observed
   *  <task-notification>, on /clear, or by TTL. See BACKGROUND_TASK_TTL_MS. */
  pendingBackgroundTasks?: Map<string, BackgroundTask>;
  /** Active harness Monitors, keyed by task id. Sticky for the same reason as
   *  background tasks: a 30m watch outlives the tail window while its events
   *  keep streaming in. Dropped on the stream-ended / expired notification, on
   *  /clear, or when expiresAt (+ grace) has passed. */
  pendingMonitors?: Map<string, ActiveMonitor>;
}
const transcriptCache = new Map<string, TranscriptCache>();

// Minimum interval between stat() calls on the same file (ms).
const MIN_STAT_INTERVAL_MS = 1000;

// Cache compaction counts so we don't need to re-read entire files
interface CompactCache {
  fileSize: number; // last known file size we scanned up to
  compactCount: number;
  lastCompactTimestamp?: number;
}
const compactCountCache = new Map<string, CompactCache>();

// Bound transcriptCache memory. Each entry holds a full activityFeed (up to 100
// msgs x 10 KB + thinking + tool results) => 1-3 MB. Entries are self-rebuilding
// from disk, so LRU + idle eviction is safe and acts as a backstop for entries
// clearSessionCaches never reaches — notably subagent transcripts (keyed by their
// own .jsonl path) and stale post-/clear sessionIds.
const MAX_TRANSCRIPT_CACHE_ENTRIES = 300;
const TRANSCRIPT_CACHE_IDLE_MS = 10 * 60_000; // drop entries untouched for 10 min
const MAX_COMPACT_CACHE_ENTRIES = 1000; // tiny per-entry; cap by count only

/**
 * Backstop eviction for transcriptCache, called after each set(). Drops entries
 * idle past TRANSCRIPT_CACHE_IDLE_MS, then, if still over the count cap, evicts
 * the least-recently-read (oldest lastCheckedAt) until back under cap.
 */
function evictTranscriptCache(now: number): void {
  for (const [key, entry] of transcriptCache) {
    if (now - entry.lastCheckedAt > TRANSCRIPT_CACHE_IDLE_MS) transcriptCache.delete(key);
  }
  if (transcriptCache.size <= MAX_TRANSCRIPT_CACHE_ENTRIES) return;
  const byAge = [...transcriptCache.entries()].sort((a, b) => a[1].lastCheckedAt - b[1].lastCheckedAt);
  const overflow = transcriptCache.size - MAX_TRANSCRIPT_CACHE_ENTRIES;
  for (let i = 0; i < overflow; i++) transcriptCache.delete(byAge[i][0]);
}

/** Test-only: current entry counts for the bounded caches. */
export function _cacheSizesForTest(): { transcript: number; compact: number } {
  return { transcript: transcriptCache.size, compact: compactCountCache.size };
}

/** Test-only: counts which tail-read branch ran, so tests can prove the append-only
 *  fast path actually fired instead of silently falling back to a full read. */
export const _tailReadStatsForTest = { full: 0, incremental: 0 };

/** Test-only: wipe the bounded caches so module-global state can't leak across tests. */
export function _resetCachesForTest(): void {
  transcriptCache.clear();
  compactCountCache.clear();
  _tailReadStatsForTest.full = 0;
  _tailReadStatsForTest.incremental = 0;
}

/** Count-only cap for compactCountCache: drop oldest by Map insertion order. */
function evictCompactCache(): void {
  while (compactCountCache.size > MAX_COMPACT_CACHE_ENTRIES) {
    const oldest = compactCountCache.keys().next().value;
    if (oldest === undefined) break;
    compactCountCache.delete(oldest);
  }
}

interface SubagentsDirCache {
  mtimeMs: number;
  agentIds: string[];
}
const subagentsDirCache = new Map<string, SubagentsDirCache>();

const proposedNameCache = new Map<string, string>();

/** sessionId → who drives this teammate session, or null for "not a teammate".
 *  Derived from the transcript head, so it is stable for the life of the session. */
const teammateIdCache = new Map<string, TeammateInfo | null>();

export function clearTranscriptCache(filePath: string): void {
  transcriptCache.delete(filePath);
  compactCountCache.delete(filePath);
}

/** Drop every cached entry tied to a specific session. Called on session delete / GC. */
export function clearSessionCaches(
  sessionId: string,
  transcriptPath?: string | null,
  cwd?: string,
): void {
  proposedNameCache.delete(sessionId);
  teammateIdCache.delete(sessionId);
  if (transcriptPath) {
    transcriptCache.delete(transcriptPath);
    compactCountCache.delete(transcriptPath);
    const subagentsDir = path.join(path.dirname(transcriptPath), sessionId, 'subagents');
    subagentsDirCache.delete(subagentsDir);
  }
  if (cwd) {
    const fallbackSubagentsDir = path.join(os.homedir(), '.claude', 'projects', cwdToSlug(cwd), sessionId, 'subagents');
    subagentsDirCache.delete(fallbackSubagentsDir);
  }
}

/**
 * Mark a transcript file as dirty — called by chokidar when the file changes.
 * The next readTranscriptState() call will re-read the file instead of
 * just re-evaluating time-based state from cache.
 */
export function markTranscriptDirty(filePath: string): void {
  const cached = transcriptCache.get(filePath);
  if (cached) cached.dirty = true;
}

/**
 * Re-evaluate isCompacting from the compactCountCache. The 5s window is
 * time-dependent, so fast-path returns must not freeze this field — the
 * compact_boundary can land within 5s of the final transcript write, which
 * would otherwise strand `isCompacting: true` until the next file change.
 */
function reEvalCompactingFromCache(filePath: string): true | undefined {
  const cc = compactCountCache.get(filePath);
  if (cc?.lastCompactTimestamp === undefined) return undefined;
  return Date.now() - cc.lastCompactTimestamp < 5000 ? true : undefined;
}

// Keep showing "scheduled" briefly past the fire time — the harness re-invoke
// takes a few seconds; without grace the badge flaps to "waiting" right before
// the wakeup lands. If the session died, the badge self-expires after this.
const SCHEDULED_WAKEUP_GRACE_MS = 30_000;

/**
 * Time-only re-evaluation of a cached scheduledWakeupAt: keep it while the
 * fire time (+ grace) is in the future, clear it once passed. Mirrors the
 * reEvalCompactingFromCache pattern — the fast paths must not freeze this.
 */
function reEvalScheduledWakeup(prev: number | undefined): number | undefined {
  if (prev === undefined) return undefined;
  return Date.now() < prev + SCHEDULED_WAKEUP_GRACE_MS ? prev : undefined;
}

// Safety valve for the sticky pending-background-task map. A notification can be
// missed (server down across the completion, or the whole exchange scrolls out of
// the tail window before we ever parse it), and without a TTL such an entry would
// pin a "running" bubble forever. 6h is well past any realistic background command.
const BACKGROUND_TASK_TTL_MS = 6 * 60 * 60 * 1000;

// The tool_result text the harness writes back for a backgrounded Bash. This — not
// the `run_in_background` input — is the launch confirmation: it is the only place
// carrying the shell id and the output path.
// The path is matched greedily: `\S+?\.` would stop at the first dot and truncate
// "…/bw5hy60h4.output" to "…/bw5hy60h4". Greedy + trailing `\.` backtracks to the
// sentence-ending period instead.
const BACKGROUND_LAUNCH_RE = /Command running in background with ID: ([^\s.]+)\. Output is being written to: (\S+)\./;

/**
 * Short name for a background command launched without a `description`
 * (skills often omit it), so the card and pill don't fall back to the shell id:
 * `"${HOME}/…/wait_for_merge.sh" --interval 120 owner/repo#561` →
 * `wait_for_merge.sh owner/repo#561`. Leading `cd …&&` and `VAR=…` are skipped;
 * flags and their values are dropped.
 */
export function commandLabel(command: unknown): string | undefined {
  if (typeof command !== 'string') return undefined;
  const firstLine = command.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'));
  if (!firstLine) return undefined;
  // `for … do X; done` / `while … do X` / `if … then X`: the loop header says
  // nothing ("for i in"), the body's first command does ("loop · docker info").
  const compound = /^(for|while|until|select|if)\b/.exec(firstLine);
  if (compound) {
    const body = /\b(?:do|then)\s+(.*)$/.exec(firstLine)?.[1];
    const inner = body ? simpleCommandLabel(body) : undefined;
    const kind = compound[1] === 'if' ? 'if' : 'loop';
    return inner ? `${kind} · ${inner}` : clip(firstLine.replace(/\s+/g, ' '));
  }
  return simpleCommandLabel(firstLine);
}

function clip(label: string): string {
  return label.length > 80 ? `${label.slice(0, 79)}…` : label;
}

function simpleCommandLabel(line: string): string | undefined {
  const segments = line.split(/\s*(?:&&|;|\|\|)\s*/).filter(Boolean);
  const main = segments.find(s => !/^(cd|export|set|source|\.)\s/.test(s)) ?? segments[0];
  if (!main) return undefined;
  const tokens = (main.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(t => t.replace(/^["']|["']$/g, ''));
  let i = 0;
  while (i < tokens.length && (/^[A-Z_][A-Z0-9_]*=/.test(tokens[i]) || /^[{(!]$/.test(tokens[i]))) i++;
  const exe = tokens[i];
  if (!exe) return undefined;
  const name = exe.split('/').pop() ?? exe;
  const args: string[] = [];
  for (let j = i + 1; j < tokens.length && args.length < 2; j++) {
    const t = tokens[j];
    if (t === '--') continue;
    if (t.startsWith('-')) {
      // Assume `--flag value` (most script flags take one); `--flag=value` is one
      // token, and short bundles like `-sf` are switches.
      if (t.startsWith('--') && !t.includes('=') && j + 1 < tokens.length && !tokens[j + 1].startsWith('-')) j++;
      continue;
    }
    if (/^[|<>&]|^\d>/.test(t)) break;
    args.push(t);
  }
  return clip([name, ...args].join(' '));
}

// Completion arrives as a <task-notification> block on three separate lines
// (queue-operation enqueue, queue-operation remove, attachment/queued_command).
// Statuses seen in the wild: completed, failed, stopped — all terminal, so the
// presence of a notification is the signal and <status> is not parsed at all.
const TASK_NOTIFICATION_TOOL_USE_RE = /<tool-use-id>([^<]+)<\/tool-use-id>/;
// Read only for the progress card's end state (✓ / ✗ / ⏹).
const TASK_NOTIFICATION_STATUS_RE = /<status>([^<]+)<\/status>/;

/**
 * Extract the tool-use-id from any line shape carrying a <task-notification>.
 * Returns undefined for every other line.
 */
function parseTaskNotificationToolUseId(parsed: {
  type?: string;
  content?: unknown;
  attachment?: { commandMode?: string; prompt?: string };
}): string | undefined {
  let xml: string | undefined;
  if (parsed.type === 'queue-operation' && typeof parsed.content === 'string') {
    xml = parsed.content;
  } else if (parsed.attachment?.commandMode === 'task-notification' && typeof parsed.attachment.prompt === 'string') {
    xml = parsed.attachment.prompt;
  }
  if (!xml || !xml.includes('<task-notification>')) return undefined;
  return TASK_NOTIFICATION_TOOL_USE_RE.exec(xml)?.[1];
}

// Models whose non-empty `thinking` text is a short visible narration (the
// real reasoning arrives as an empty block carrying only a signature). Measured
// across local transcripts: every non-empty thinking block is one of these, all
// under ~450 chars; Opus / Haiku thinking text is always empty.
const VISIBLE_THINKING_MODEL_RE = /^claude-(fable|mythos)/;
export function isVisibleThinkingModel(model: string | undefined): boolean {
  return typeof model === 'string' && VISIBLE_THINKING_MODEL_RE.test(model);
}

// Harness Monitor (Claude Code ≥ 2.1.27x): the tool_result confirms the launch
// immediately — "Monitor started (task X, expires in 30m …)" — and each event
// then arrives as a <task-notification> carrying <task-id> + <event>, with no
// <tool-use-id>. The stream end / expiry are notifications on the same task id.
const MONITOR_LAUNCH_RE = /^Monitor started \(task ([^,)\s]+)(?:, expires in (\d+)m)?/;
const MONITOR_EVENT_SUMMARY_RE = /<summary>Monitor event: \\?"([\s\S]*?)\\?"<\/summary>/;
const MONITOR_ENDED_SUMMARY_RE = /<summary>Monitor \\?"([\s\S]*?)\\?" stream ended<\/summary>/;
const MONITOR_EXPIRED_EVENT_RE = /<event>\s*\[Monitor expired/;
const MONITOR_DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
// Keep an expired-by-clock monitor briefly: the harness writes the expiry
// notification a moment after the deadline, and that is the authoritative end.
const MONITOR_EXPIRY_GRACE_MS = 60_000;

export interface MonitorNotification {
  taskId: string;
  kind: 'event' | 'ended' | 'expired';
  description?: string;
  event?: string;
  timestamp?: string;
}

/**
 * The <task-notification> XML from any line shape that carries one: the
 * queue-operation enqueue/remove, the attachment/queued_command, or the user
 * turn the harness injects (string content, origin.kind = 'task-notification').
 */
function taskNotificationXml(parsed: {
  type?: string;
  content?: unknown;
  attachment?: { commandMode?: string; prompt?: string };
  message?: { content?: unknown };
}): string | undefined {
  let xml: string | undefined;
  if (parsed.type === 'queue-operation' && typeof parsed.content === 'string') {
    xml = parsed.content;
  } else if (parsed.attachment?.commandMode === 'task-notification' && typeof parsed.attachment.prompt === 'string') {
    xml = parsed.attachment.prompt;
  } else if (parsed.type === 'user') {
    const c = parsed.message?.content;
    if (typeof c === 'string') xml = c;
    else if (Array.isArray(c)) {
      const t = (c as Array<{ type?: string; text?: string }>).find(b => b.type === 'text' && typeof b.text === 'string');
      xml = t?.text;
    }
  }
  return xml && xml.includes('<task-notification>') ? xml : undefined;
}

/** Classify a <task-notification> that belongs to a harness Monitor; undefined for any other task. */
export function parseMonitorNotification(xml: string, timestamp?: string): MonitorNotification | undefined {
  const taskId = /<task-id>([^<]+)<\/task-id>/.exec(xml)?.[1]?.trim();
  if (!taskId) return undefined;
  const ended = MONITOR_ENDED_SUMMARY_RE.exec(xml);
  if (ended) return { taskId, kind: 'ended', description: ended[1], timestamp };
  const ev = MONITOR_EVENT_SUMMARY_RE.exec(xml);
  if (!ev) return undefined;
  const event = /<event>([\s\S]*?)<\/event>/.exec(xml)?.[1]?.trim();
  if (MONITOR_EXPIRED_EVENT_RE.test(xml)) return { taskId, kind: 'expired', description: ev[1], event, timestamp };
  return { taskId, kind: 'event', description: ev[1], event, timestamp };
}

/**
 * Re-evaluate the time-dependent state from a cached stateHint without any file I/O.
 * Returns null if the state hasn't changed (caller can skip broadcasting).
 */
function reEvalStateFromCache(cached: TranscriptCache): { state: WorkerState; needsPermission?: boolean } {
  const ageSec = (Date.now() - cached.fileModifiedMs) / 1000;
  const isBypass = cached.result.permissionMode === 'bypassPermissions';
  // Turn boundaries read from the transcript are not a matter of timing. Ahead
  // of the 2-minute rule below: a tool can run, and a model can think, longer.
  if (cached.stateHint === 'turn_ended') return { state: 'waiting' };
  if (cached.stateHint === 'turn_open') return { state: ageSec < OPEN_TURN_MAX_SEC ? 'working' : 'waiting' };
  // After 2 minutes of no file updates, assume the session/subagent is stale
  // But still check for pending tool_use → permission prompt
  if (ageSec > 120) {
    if (cached.stateHint === 'tool_use') return { state: 'waiting', needsPermission: isBypass ? undefined : true };
    // ask_user_question stays waiting without permission flag
    return { state: 'waiting' };
  }
  switch (cached.stateHint) {
    case 'tool_use': {
      // Collapse middle band: go directly working → waiting. 'thinking' is only
      // emitted by evidence-based paths (codex_reasoning, recent thinking block).
      // 20s threshold: Explore/fast agents routinely take 10-15s per tool call,
      // causing false waiting blinks at the old 5s threshold.
      const state: WorkerState = ageSec < 20 ? 'working' : 'waiting';
      // Tool pending >25s with no result → likely permission prompt (not in bypass mode)
      const needsPermission = ageSec > 25 && !isBypass ? true : undefined;
      return { state, needsPermission };
    }
    case 'ask_user_question': {
      // AskUserQuestion — never a permission prompt, just goes to waiting
      const state: WorkerState = ageSec < 5 ? 'working' : 'waiting';
      return { state };
    }
    case 'assistant_text': {
      const state: WorkerState = ageSec < 5 ? 'working' : 'waiting';
      return { state };
    }
    case 'tool_result':  return { state: ageSec < 8 ? 'working' : 'waiting' };
    case 'user_input':   return { state: ageSec < 8 ? 'working' : 'waiting' };
    case 'codex_reasoning': return { state: ageSec < 6 ? 'thinking' : 'working' };
    case 'none':         return { state: 'waiting' };
  }
}

// Codex rollouts are not always read from ~/.codex/sessions: archive copies,
// shadow copies and stray hard links in ~/.claude/projects carry the same bytes
// under another path. Judging by path alone parses those as an empty Claude
// feed, so fall back to the first record — a rollout always opens with
// `session_meta`, a Claude transcript never does. Cached: the answer for a
// path never changes.
const codexSniffCache = new Map<string, boolean>();
const CODEX_SNIFF_CACHE_MAX = 500;

/** Transcripts no Claude-format reader should touch (own parsers, other shapes). */
function isForeignTranscript(filePath: string): boolean {
  return isAntigravityTranscriptPath(filePath) || isCodexTranscript(filePath);
}

function isCodexTranscript(filePath: string): boolean {
  if (filePath.replace(/\\/g, '/').includes('/.codex/sessions/')) return true;
  const cached = codexSniffCache.get(filePath);
  if (cached !== undefined) return cached;
  let isCodex = false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(256);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const head = buf.toString('utf8', 0, n);
    isCodex = /^\{[^\n]*"type":"session_meta"/.test(head);
  } catch {
    return false; // unreadable now — don't cache, it may appear later
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  if (codexSniffCache.size >= CODEX_SNIFF_CACHE_MAX) codexSniffCache.clear();
  codexSniffCache.set(filePath, isCodex);
  return isCodex;
}

export function clearProposedNameCache(sessionId: string): void {
  proposedNameCache.delete(sessionId);
  teammateIdCache.delete(sessionId);
}

/** Look up shadow path for a sessionId via sessionStore (ovrId required). */
function findShadowTranscript(sessionId: string): string | null {
  const rec = sessionStore.getBySessionId(sessionId);
  if (!rec?.overlordId) return null;
  const shadow = shadowPathFor(rec.overlordId, sessionId);
  try { return fs.existsSync(shadow) ? shadow : null; } catch { return null; }
}

export function cwdToSlug(cwd: string): string {
  // Match Claude's actual project-dir scheme exactly: replace \, :, / with -
  // and PRESERVE the leading dash. Claude writes its transcripts under
  // ~/.claude/projects/-Users-foo-bar/<sessionId>.jsonl (with leading dash);
  // stripping it caused findTranscriptPath to miss the canonical file and
  // fall through to the (potentially stale) shadow copy, which made the UI
  // appear frozen for sessions whose canonical was being updated externally
  // (e.g. a user-driven `claude --resume` not spawned via auto-resume).
  return cwd.replace(/[\\:/]/g, '-');
}

export function findTranscriptPath(cwd: string, sessionId: string): string | null {
  const slug = cwdToSlug(cwd);
  const filePath = path.join(os.homedir(), '.claude', 'projects', slug, `${sessionId}.jsonl`);
  try {
    if (fs.existsSync(filePath)) {
      return filePath;
    }
  } catch {
    // ignore
  }
  return findShadowTranscript(sessionId);
}

/**
 * When a session's transcript is stale (>1h old) but the process is alive, the session
 * may have been /clear'd — Claude creates a new sessionId + transcript but the session
 * file still references the old one. Scan the project dir for a recently-modified
 * transcript that isn't already tracked by another session.
 *
 * To verify ownership, read the first 4KB of the candidate and check if it references
 * the stale session's ID (e.g. in task output paths or queue operations).
 */
export function findFresherTranscript(cwd: string, excludeSessionId: string, knownSessionIds: Set<string>): string | null {
  const slug = cwdToSlug(cwd);
  const dir = path.join(os.homedir(), '.claude', 'projects', slug);
  try {
    const files = fs.readdirSync(dir);
    const candidates: Array<{ path: string; mtimeMs: number }> = [];
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const sid = file.replace('.jsonl', '');
      if (sid === excludeSessionId) continue;
      if (knownSessionIds.has(sid)) continue;
      const full = path.join(dir, file);
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile()) continue;
        if (Date.now() - stat.mtimeMs > 3600_000) continue;
        candidates.push({ path: full, mtimeMs: stat.mtimeMs });
      } catch { /* skip */ }
    }
    // Sort by most recent first
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    // Verify ownership: read head of candidate, check if it references the stale sessionId
    for (const c of candidates) {
      try {
        const fd = fs.openSync(c.path, 'r');
        const buf = Buffer.alloc(4096);
        const bytesRead = fs.readSync(fd, buf, 0, 4096, 0);
        fs.closeSync(fd);
        const head = buf.toString('utf-8', 0, bytesRead);
        if (head.includes(excludeSessionId)) {
          return c.path;
        }
      } catch { /* skip */ }
    }
    return null;
  } catch { return null; }
}

/**
 * Read the first few substantive user messages from the start of a transcript.
 * Returns them joined so Haiku can infer the real task even if the first message
 * is trivial ("continue", "ok", etc.).
 */
export function readFirstUserMessage(transcriptPath: string): string {
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    let content = '';
    try {
      const buf = Buffer.alloc(96 * 1024);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      content = buf.slice(0, bytesRead).toString('utf-8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = content.split('\n');
    const collected: string[] = [];
    for (const line of lines) {
      if (!line.trim() || collected.length >= 4) break;
      try {
        const parsed = JSON.parse(line) as {
          type?: string;
          message?: { role?: string; content?: unknown };
          payload?: { role?: string; content?: Array<{ text?: string }> };
        };
        let text = '';
        // Claude format
        if (parsed.type === 'user') {
          const c = parsed.message?.content;
          const arr = Array.isArray(c) ? c : [];
          const textBlock = arr.find((b: { type?: string; text?: string }) => b.type === 'text');
          text = (typeof textBlock?.text === 'string' ? textBlock.text : typeof c === 'string' ? c : '').trim();
          if (text.startsWith('<environment_details') || text.startsWith('<local-command') || text.startsWith('<command-name>')) text = '';
          // A teammate hand-off carries the real task inside the wrapper — hand
          // Haiku the task, not the XML.
          text = unwrapTeammateMessage(text);
          // Strip trailing environment/system blocks appended to user messages
          const envIdx = text.indexOf('<environment_details');
          if (envIdx > 0) text = text.slice(0, envIdx).trim();
        }
        // Codex format
        if (parsed.type === 'response_item' && parsed.payload?.role === 'user') {
          const raw = (parsed.payload.content ?? []).map((b) => b.text ?? '').join(' ').trim();
          if (!raw.startsWith('<environment_context>')) text = raw;
        }
        if (text.length >= 8) collected.push(text.slice(0, 300));
      } catch { /* skip malformed lines */ }
    }
    return collected.join('\n\n---\n\n');
  } catch { /* ignore */ }
  return '';
}

/**
 * Resolve a resumable sessionId + transcript path.
 *
 * When `claude --resume <id>` is invoked, Claude needs `{id}.jsonl` to exist on disk.
 * After a resume, Claude may keep appending to the parent's jsonl and never create
 * `{currentSessionId}.jsonl` — leaving the session unresumable by currentSessionId.
 *
 * Fallback: walk `lineage.history` newest→oldest (then `resumedFrom`) for a sessionId
 * whose jsonl does exist, and resume that one instead.
 */
export function resolveResumableSessionId(
  sessionId: string,
  cwd: string,
): { sessionId: string; transcriptPath: string } | null {
  const primary = findTranscriptPath(cwd, sessionId) ?? findTranscriptPathAnywhere(sessionId);
  if (primary) return { sessionId, transcriptPath: primary };

  const ovr = sessionStore.getBySessionId(sessionId);
  if (!ovr) return null;

  const history = [...ovr.lineage.history].reverse();
  for (const entry of history) {
    if (entry.sessionId === sessionId) continue;
    const p = findTranscriptPath(cwd, entry.sessionId) ?? findTranscriptPathAnywhere(entry.sessionId);
    if (p) return { sessionId: entry.sessionId, transcriptPath: p };
  }
  if (ovr.resumedFrom && ovr.resumedFrom !== sessionId) {
    const p = findTranscriptPath(cwd, ovr.resumedFrom) ?? findTranscriptPathAnywhere(ovr.resumedFrom);
    if (p) return { sessionId: ovr.resumedFrom, transcriptPath: p };
  }
  return null;
}

export function findTranscriptPathAnywhere(sessionId: string): string | null {
  const projectsDir = path.join(os.homedir(), '.claude', 'projects');
  try {
    if (!fs.existsSync(projectsDir)) return null;
    const slugDirs = fs.readdirSync(projectsDir);
    for (const slug of slugDirs) {
      const candidate = path.join(projectsDir, slug, `${sessionId}.jsonl`);
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch { /* skip */ }
    }
  } catch { /* ignore */ }
  return findShadowTranscript(sessionId);
}

/**
 * Read the tail of a file, guaranteeing at least TARGET_LINES complete JSONL lines.
 *
 * Problem with a fixed byte window: a single tool_result line can be 3MB+, so a 2MB
 * window captures nothing but the middle of that one line — user messages before it vanish.
 *
 * Fix: start with INITIAL_TAIL_BYTES; if we get fewer than TARGET_LINES complete lines,
 * double the window and retry. Cap at MAX_TAIL_BYTES or the full file size.
 * Fast path (small file or normal line sizes) is unchanged — only one read.
 */
const INITIAL_TAIL_BYTES = 2 * 1024 * 1024;  // 2MB first attempt
const MAX_TAIL_BYTES     = 32 * 1024 * 1024; // 32MB hard cap
const TARGET_LINES = 500; // minimum complete lines before we stop expanding

function readFileTail(filePath: string, fileSize: number): string[] {
  if (fileSize <= INITIAL_TAIL_BYTES) {
    // Small file — read it all, every line is complete
    const content = fs.readFileSync(filePath, 'utf-8');
    return content.split('\n').filter((l) => l.trim().length > 0);
  }

  const fd = fs.openSync(filePath, 'r');
  try {
    let windowSize = INITIAL_TAIL_BYTES;

    while (true) {
      const offset   = Math.max(0, fileSize - windowSize);
      const readSize = fileSize - offset;
      const buf      = Buffer.alloc(readSize);
      const bytesRead = fs.readSync(fd, buf, 0, readSize, offset);
      const raw   = buf.toString('utf-8', 0, bytesRead);
      const lines = raw.split('\n').filter((l) => l.trim().length > 0);

      if (offset === 0) {
        // Read the entire file — all lines are complete, return as-is
        return lines;
      }

      // Drop first line — it started mid-file so it may be a partial record
      const completeLines = lines.length > 1 ? lines.slice(1) : [];

      if (completeLines.length >= TARGET_LINES || windowSize >= MAX_TAIL_BYTES) {
        // Enough lines, or hit the cap — return what we have
        return completeLines;
      }

      // Too few complete lines (giant lines dominate the window) — double and retry
      windowSize = Math.min(windowSize * 2, MAX_TAIL_BYTES, fileSize);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Cheap 1-byte read: does the file end on a newline (a clean line boundary)? */
function fileEndsWithNewline(filePath: string, fileSize: number): boolean {
  if (fileSize <= 0) return false;
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(1);
    fs.readSync(fd, buf, 0, 1, fileSize - 1);
    return buf[0] === 0x0a;
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Append-only fast path for readFileTail: given the lines we last parsed and the
 * byte offset we consumed up to, read ONLY the bytes appended since then, merge the
 * new complete lines into the retained buffer, and trim the buffer back to the same
 * INITIAL_TAIL_BYTES window readFileTail would use — so the returned lines are
 * byte-for-byte what a fresh readFileTail() would produce.
 *
 * Returns null when the incremental assumptions don't hold (caller falls back to a
 * full readFileTail): no prior buffer, file shrank/unchanged, the appended chunk
 * would leave fewer than TARGET_LINES after trimming (giant-line case that
 * readFileTail handles by expanding its window), or a read error.
 *
 * The parsed offset always sits just after a `\n` (a single ASCII byte, never part
 * of a multi-byte UTF-8 sequence), so reading [fromBytes, fileSize) never splits a
 * character. A trailing partial line (write in flight) is dropped and its bytes are
 * NOT consumed — parsedUpToBytes stops before it so the next poll re-reads it.
 */
function readFileTailIncremental(
  filePath: string,
  fileSize: number,
  prevLines: string[],
  fromBytes: number,
): { lines: string[]; parsedUpToBytes: number } | null {
  if (fromBytes <= 0 || fileSize <= fromBytes) return null;
  let raw: string;
  const fd = fs.openSync(filePath, 'r');
  try {
    const readSize = fileSize - fromBytes;
    const buf = Buffer.alloc(readSize);
    const bytesRead = fs.readSync(fd, buf, 0, readSize, fromBytes);
    raw = buf.toString('utf-8', 0, bytesRead);
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }

  // A trailing partial line has no closing newline. Consume only up to the last one.
  const endsWithNewline = raw.endsWith('\n');
  const partialBytes = endsWithNewline ? 0 : Buffer.byteLength(raw.slice(raw.lastIndexOf('\n') + 1), 'utf-8');
  const newLines = raw.split('\n').filter((l) => l.trim().length > 0);
  const completeNew = endsWithNewline ? newLines : newLines.slice(0, -1);
  if (completeNew.length === 0) return null;

  const merged = prevLines.concat(completeNew);

  // Trim from the front to match readFileTail's INITIAL_TAIL_BYTES window.
  let budget = INITIAL_TAIL_BYTES;
  let keepFrom = merged.length;
  for (let i = merged.length - 1; i >= 0; i--) {
    budget -= Buffer.byteLength(merged[i], 'utf-8') + 1; // +1 for the newline
    if (budget < 0) break;
    keepFrom = i;
  }
  const trimmed = keepFrom > 0 ? merged.slice(keepFrom) : merged;
  // Giant-line case: readFileTail would have expanded its window past 2MB to reach
  // TARGET_LINES. We can't reproduce that from the buffer alone — fall back.
  if (keepFrom > 0 && trimmed.length < TARGET_LINES) return null;

  return { lines: trimmed, parsedUpToBytes: fileSize - partialBytes };
}

/** Read size for the compact_boundary scan — far below V8's ~512MB string cap. */
const COMPACT_SCAN_CHUNK_BYTES = 16 * 1024 * 1024;

/**
 * Incrementally scan for compact_boundary events.
 * Only reads new content since the last scan, caching the count.
 */
function detectCompactionIncremental(filePath: string, fileSize: number): { compactCount: number; isCompacting: boolean } {
  const cached = compactCountCache.get(filePath);
  const now = Date.now();

  // If the file shrank (transcript replaced during compaction), reset the cache
  // so we re-scan from the beginning of the new file.
  const fileShrank = cached && fileSize < cached.fileSize;
  let compactCount = fileShrank ? 0 : (cached?.compactCount ?? 0);
  let lastCompactTimestamp = fileShrank ? undefined : cached?.lastCompactTimestamp;
  const scanFrom = fileShrank ? 0 : (cached?.fileSize ?? 0);

  if (scanFrom < fileSize) {
    // Read only the new portion of the file, in chunks: a first scan of a
    // >512MB transcript as one string throws ERR_STRING_TOO_LONG, and the
    // caller's catch then reports a live session as closed.
    const scan = (part: Buffer) => {
      // Quick byte check before decoding/JSON parsing — most chunks have none.
      if (part.indexOf('compact_boundary') === -1) return;
      for (const line of part.toString('utf-8').split('\n')) {
        if (!line.includes('compact_boundary')) continue;
        try {
          const parsed = JSON.parse(line) as { type?: string; subtype?: string; timestamp?: string };
          if (parsed.type === 'system' && parsed.subtype === 'compact_boundary') {
            compactCount++;
            if (parsed.timestamp) {
              const ts = new Date(parsed.timestamp).getTime();
              if (!isNaN(ts) && (lastCompactTimestamp === undefined || ts > lastCompactTimestamp)) {
                lastCompactTimestamp = ts;
              }
            }
          }
        } catch { /* skip */ }
      }
    };
    const fd = fs.openSync(filePath, 'r');
    try {
      let carry: Buffer = Buffer.alloc(0);
      for (let pos = scanFrom; pos < fileSize; ) {
        const len = Math.min(COMPACT_SCAN_CHUNK_BYTES, fileSize - pos);
        const chunk = Buffer.alloc(len);
        const n = fs.readSync(fd, chunk, 0, len, pos);
        if (n <= 0) break;
        pos += n;
        const buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
        // Scan whole lines only; carry a trailing partial line into the next chunk.
        const nl = buf.lastIndexOf(10);
        if (nl === -1) { carry = buf; continue; }
        scan(buf.subarray(0, nl));
        carry = buf.subarray(nl + 1);
      }
      if (carry.length) scan(carry);
    } finally {
      fs.closeSync(fd);
    }
  }

  compactCountCache.set(filePath, { fileSize, compactCount, lastCompactTimestamp });
  evictCompactCache();

  const isCompacting = lastCompactTimestamp !== undefined && now - lastCompactTimestamp < 5000;
  return { compactCount, isCompacting };
}

function describeInput(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const obj = input as Record<string, unknown>;
  // AskUserQuestion: surface the actual question(s) so the feed row isn't blank.
  if (Array.isArray(obj.questions)) {
    const qs = (obj.questions as Array<{ question?: unknown }>)
      .map(q => (typeof q?.question === 'string' ? q.question : ''))
      .filter(Boolean);
    if (qs.length > 0) return qs.join(' · ').slice(0, 200);
  }
  // file_path must survive intact: the client uses it verbatim to fetch the file
  // for the diff viewer, so a 100-char cut turns into "File unavailable".
  // PATH_MAX is 1024 on darwin/linux — that is the only bound needed here.
  if (typeof obj.file_path === 'string') return obj.file_path.slice(0, 1024);
  const val = obj.description ?? obj.command ?? obj.pattern ?? obj.prompt ?? obj.query ?? '';
  return String(val).slice(0, 100);
}

function buildToolDurations(lines: string[]): Map<string, number> {
  const toolStartMs = new Map<string, number>();
  const toolEndMs = new Map<string, number>();
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as {
        type?: string;
        timestamp?: string;
        message?: {
          content?: Array<{ type?: string; id?: string; tool_use_id?: string }>;
        };
      };
      if (parsed.type === 'assistant' && parsed.timestamp && Array.isArray(parsed.message?.content)) {
        const ts = Date.parse(parsed.timestamp);
        if (!isNaN(ts)) {
          for (const block of parsed.message!.content!) {
            if (block.type === 'tool_use' && block.id) {
              toolStartMs.set(block.id, ts);
            }
          }
        }
      } else if (parsed.type === 'user' && parsed.timestamp && Array.isArray(parsed.message?.content)) {
        const ts = Date.parse(parsed.timestamp);
        if (!isNaN(ts)) {
          for (const block of parsed.message!.content!) {
            if (block.type === 'tool_result' && block.tool_use_id) {
              toolEndMs.set(block.tool_use_id, ts);
            }
          }
        }
      }
    } catch {
      // skip malformed lines
    }
  }
  const durationMs = new Map<string, number>();
  for (const [id, start] of toolStartMs) {
    const end = toolEndMs.get(id);
    if (end !== undefined && end > start) {
      durationMs.set(id, end - start);
    }
  }
  return durationMs;
}

const MAX_RESULT_LENGTH = 3000;

/** Cap for conversational message text. Deliberately higher than the 10k cap used
 *  for tool fields: plans and specs routinely run past 10k, and the shared cap cut
 *  them mid-word with no marker, so a partial message was indistinguishable from a
 *  complete one. Anything still over this sets `contentTruncated` so the UI can say so. */
const MAX_MESSAGE_LENGTH = 32000;

function capMessage(t: string): { content: string; contentTruncated?: true } {
  return t.length > MAX_MESSAGE_LENGTH
    ? { content: t.slice(0, MAX_MESSAGE_LENGTH), contentTruncated: true }
    : { content: t };
}

/** Claude appends "(disable recaps in /config)" to every away_summary. It is a TUI
 *  hint, not part of the recap — drop it before it reaches the conversation feed. */
function stripRecapFooter(text: string): string {
  return text.replace(/\s*\(disable recaps in \/config\)\s*$/, '').trim();
}

function buildToolResults(lines: string[]): Map<string, { content: string; isError: boolean }> {
  const results = new Map<string, { content: string; isError: boolean }>();
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as {
        type?: string;
        message?: {
          content?: Array<{
            type?: string;
            tool_use_id?: string;
            content?: string | Array<{ type?: string; text?: string }>;
            is_error?: boolean;
          }>;
        };
      };
      if (parsed.type === 'user' && Array.isArray(parsed.message?.content)) {
        for (const block of parsed.message!.content!) {
          if (block.type === 'tool_result' && block.tool_use_id) {
            let text = '';
            if (typeof block.content === 'string') {
              text = block.content;
            } else if (Array.isArray(block.content)) {
              text = block.content
                .filter(b => b.type === 'text' && typeof b.text === 'string')
                .map(b => b.text!)
                .join('\n');
            }
            if (text.length > MAX_RESULT_LENGTH) {
              text = text.slice(0, MAX_RESULT_LENGTH) + '…';
            }
            results.set(block.tool_use_id, { content: text, isError: block.is_error === true });
          }
        }
      }
    } catch {
      // skip malformed lines
    }
  }
  return results;
}

/** Fills a Claude tool_use feed item with what the detail panel expands:
 *  Edit/Write diff strings, the full input JSON, duration and result. Shared by
 *  the live tail and the "load older" page so both rows stay clickable. */
function attachToolDetails(
  item: ActivityItem,
  block: { name?: string; input?: unknown; id?: unknown },
  toolDurations: Map<string, number>,
  toolResults: Map<string, { content: string; isError: boolean }>,
  maxContentLength: number,
): void {
  if (block.input && typeof block.input === 'object') {
    const inp = block.input as Record<string, unknown>;
    if (block.name === 'Edit') {
      if (typeof inp.old_string === 'string') {
        item.oldString = inp.old_string.slice(0, maxContentLength);
        if (inp.old_string.length > maxContentLength) item.oldStringTruncated = true;
      }
      if (typeof inp.new_string === 'string') {
        item.newString = inp.new_string.slice(0, maxContentLength);
        if (inp.new_string.length > maxContentLength) item.newStringTruncated = true;
      }
    } else if (block.name === 'Write') {
      if (typeof inp.content === 'string') {
        item.oldString = '';
        item.newString = inp.content.slice(0, maxContentLength);
        if (inp.content.length > maxContentLength) item.newStringTruncated = true;
      }
    }
    // Full input JSON. Only a pathological string value (a Write of a
    // whole file beyond the message cap) is cut — a long Bash command
    // must stay readable end to end.
    const trimmed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(inp)) {
      if (typeof v === 'string' && v.length > MAX_MESSAGE_LENGTH) {
        trimmed[k] = v.slice(0, MAX_MESSAGE_LENGTH) + '…';
      } else {
        trimmed[k] = v;
      }
    }
    item.inputJson = JSON.stringify(trimmed, null, 2);
  }
  const blockId = typeof block.id === 'string' ? block.id : undefined;
  if (blockId) {
    const dur = toolDurations.get(blockId);
    if (dur !== undefined) item.durationMs = dur;
    const res = toolResults.get(blockId);
    if (res !== undefined && res.content.length > 0) {
      item.resultJson = res.content;
      if (res.isError) item.isError = true;
    }
  }
}

/** One ScheduleWakeup call mined from the transcript tail — for the on-demand
 *  Detail-panel stats endpoint. Not part of the WS snapshot. */
export interface ScheduledWakeupInfo {
  scheduledAt?: string;   // ISO timestamp of the tool_use
  fireAt?: number;        // epoch ms (absent for stop calls)
  delaySeconds?: number;  // raw input value (pre-clamp)
  reason?: string;
  prompt?: string;
  status: 'pending' | 'fired' | 'stopped' | 'superseded' | 'unconfirmed';
}

const MAX_WAKEUP_HISTORY = 10;

/**
 * All ScheduleWakeup calls in the transcript tail, newest first (capped at 10).
 * Only the newest entry can be 'pending' — every ScheduleWakeup call replaces
 * the previous pending wakeup, so older ones are 'superseded' (or 'stopped').
 * Reads the tail directly (no shared cache mutation) — this is an on-demand
 * REST path, not the 3s poll.
 */
export function readScheduledWakeups(filePath: string): ScheduledWakeupInfo[] {
  let lines: string[];
  try {
    const stat = fs.statSync(filePath);
    lines = readFileTail(filePath, stat.size);
  } catch {
    return [];
  }
  const toolResults = buildToolResults(lines);
  const out: ScheduledWakeupInfo[] = [];
  for (let i = lines.length - 1; i >= 0 && out.length < MAX_WAKEUP_HISTORY; i--) {
    let parsed: { type?: string; timestamp?: string; message?: { content?: unknown } };
    try { parsed = JSON.parse(lines[i]) as typeof parsed; } catch { continue; }
    if (parsed.type !== 'assistant' || !Array.isArray(parsed.message?.content)) continue;
    const blocks = parsed.message!.content as Array<{ type?: string; name?: string; id?: string; input?: unknown }>;
    for (let j = blocks.length - 1; j >= 0 && out.length < MAX_WAKEUP_HISTORY; j--) {
      const block = blocks[j];
      if (block.type !== 'tool_use' || block.name !== 'ScheduleWakeup') continue;
      const inp = (block.input && typeof block.input === 'object') ? block.input as Record<string, unknown> : {};
      const res = block.id ? toolResults.get(block.id) : undefined;
      const isStop = inp.stop === true;
      const delaySeconds = typeof inp.delaySeconds === 'number' ? inp.delaySeconds : undefined;
      let fireAt: number | undefined;
      if (!isStop && delaySeconds !== undefined && parsed.timestamp) {
        const t = Date.parse(parsed.timestamp) + Math.min(3600, Math.max(60, delaySeconds)) * 1000;
        if (Number.isFinite(t)) fireAt = t;
      }
      let status: ScheduledWakeupInfo['status'];
      if (isStop) {
        status = 'stopped';
      } else if (!res || res.isError) {
        status = 'unconfirmed';
      } else if (out.length > 0) {
        status = 'superseded';
      } else if (fireAt !== undefined && Date.now() < fireAt + SCHEDULED_WAKEUP_GRACE_MS) {
        status = 'pending';
      } else {
        status = 'fired';
      }
      out.push({
        scheduledAt: parsed.timestamp,
        fireAt,
        delaySeconds,
        reason: typeof inp.reason === 'string' ? inp.reason : undefined,
        prompt: typeof inp.prompt === 'string' ? inp.prompt : undefined,
        status,
      });
    }
  }
  return out;
}

export function readTranscriptState(filePath: string): {
  state: WorkerState;
  lastActivity: string;
  lastMessage?: string;
  activityFeed?: ActivityItem[];
  model?: string;
  inputTokens?: number;
  contextWindow?: number;
  compactCount?: number;
  isCompacting?: boolean;
  needsPermission?: boolean;
  permissionPromptText?: string;
  permissionMode?: string;
  pendingQuestion?: PendingQuestionSet;
  // true iff the file on disk is smaller than the last cached size — a signal
  // that the transcript was rewritten in place (e.g. /clear inside a --resume'd
  // session, which keeps the same sessionId and same file path). Jsonl
  // transcripts are append-only under normal operation, so shrinkage ⇒ clear.
  transcriptTruncated?: boolean;
  // Approved plans detected via ExitPlanMode tool_use in this transcript.
  // stateManager dedupes on planToolUseId and persists as plan-kind Tasks.
  detectedPlans?: Array<{ planToolUseId: string; plan: string; timestamp?: string; planStatus: 'approved' | 'rejected' | 'pending' }>;
  // In-flight Monitor tool_use blocks — present while streaming (no tool_result yet).
  activeMonitors?: ActiveMonitor[];
  // Epoch ms when a pending ScheduleWakeup fires — see the ScheduleWakeup block below.
  scheduledWakeupAt?: number;
  // Epoch ms of the ScheduleWakeup call itself — the badge shows elapsed since this.
  scheduledWakeupSetAt?: number;
  // The `reason` input of that pending call — one sentence, shown in the UI.
  scheduledWakeupReason?: string;
  // Launched-but-unfinished `Bash(run_in_background: true)` commands. Sticky across
  // reads (see TranscriptCache.pendingBackgroundTasks) — unlike scheduledWakeupAt
  // these outlive the tail window, so they cannot be re-derived by a bounded scan.
  backgroundTasks?: BackgroundTask[];
  // JIRA-shaped ticket keys mined from the transcript tail. Capped at 5.
  jiraKeys?: string[];
  // `owner/repo#number` refs from PR URLs in the tail (wider scan). Capped at 5.
  prRefs?: string[];
  // The subset printed by this session's own `gh pr create`.
  prRefsAuthored?: string[];
  // `owner/repo:branch` refs this session pushed (from `git push` output).
  branches?: string[];
  // Worktrees created and folders worked in, oldest first (see git/worktrees.ts).
  worktreeEvents?: WorktreeEvent[];
  // Skill/command names from slash-command invocations in the tail. Capped at 12.
  skillsUsed?: string[];
  // <status> of background-task notifications seen in this window, by tool-use-id.
  // Not sticky: progressStore latches the end state itself.
  backgroundTaskStatuses?: Record<string, string>;
} {
  if (isAntigravityTranscriptPath(filePath)) {
    return readAntigravityTranscriptState(filePath);
  }
  if (isCodexTranscript(filePath)) {
    return readCodexTranscriptState(filePath);
  }
  try {
    const now = Date.now();
    const cached = transcriptCache.get(filePath);

    // Fast path: file not dirty and we checked recently → just re-evaluate time-based state
    if (cached && !cached.dirty && (now - cached.lastCheckedAt) < MIN_STAT_INTERVAL_MS) {
      const reEval = reEvalStateFromCache(cached);
      const isCompacting = reEvalCompactingFromCache(filePath);
      const scheduledWakeupAt = reEvalScheduledWakeup(cached.result.scheduledWakeupAt);
      if (reEval.state !== cached.result.state
          || reEval.needsPermission !== cached.result.needsPermission
          || isCompacting !== cached.result.isCompacting
          || scheduledWakeupAt !== cached.result.scheduledWakeupAt) {
        cached.result = { ...cached.result, state: reEval.state, needsPermission: reEval.needsPermission, isCompacting, scheduledWakeupAt, scheduledWakeupSetAt: scheduledWakeupAt ? cached.result.scheduledWakeupSetAt : undefined, scheduledWakeupReason: scheduledWakeupAt ? cached.result.scheduledWakeupReason : undefined };
      }
      return cached.result;
    }

    // Medium path: stat the file to check mtime/size
    const stat = fs.statSync(filePath);
    const fileModifiedMs = stat.mtimeMs;
    // Shrinkage signal: jsonl transcripts are append-only, so a smaller file
    // size than last read means the file was rewritten (e.g. /clear inside a
    // --resume'd session, which keeps the same sessionId). Callers use this
    // to drop stale pre-clear state (activityFeed, currentTask, etc.).
    const transcriptTruncated = cached !== undefined && stat.size < cached.fileSize;

    // File unchanged (same mtime AND size, not dirty) → re-evaluate time-based state only
    if (cached && !cached.dirty && cached.mtimeMs === fileModifiedMs && cached.fileSize === stat.size) {
      cached.lastCheckedAt = now;
      cached.fileModifiedMs = fileModifiedMs;
      const reEval = reEvalStateFromCache(cached);
      const isCompacting = reEvalCompactingFromCache(filePath);
      const scheduledWakeupAt = reEvalScheduledWakeup(cached.result.scheduledWakeupAt);
      if (reEval.state !== cached.result.state
          || reEval.needsPermission !== cached.result.needsPermission
          || isCompacting !== cached.result.isCompacting
          || scheduledWakeupAt !== cached.result.scheduledWakeupAt) {
        cached.result = { ...cached.result, state: reEval.state, needsPermission: reEval.needsPermission, isCompacting, scheduledWakeupAt, scheduledWakeupSetAt: scheduledWakeupAt ? cached.result.scheduledWakeupSetAt : undefined, scheduledWakeupReason: scheduledWakeupAt ? cached.result.scheduledWakeupReason : undefined };
      }
      return cached.result;
    }

    const ageSec = (now - fileModifiedMs) / 1000;

    const MAX_FEED_MESSAGES = 100;
    const MAX_CONTENT_LENGTH = 10000;

    // Read only the tail of the file — avoids reading entire multi-MB transcripts.
    // Append-only fast path: if the file merely grew since the last full parse,
    // read just the new bytes and merge, instead of re-parsing the whole 2MB window
    // every 3s poll (the dominant cost for actively-writing large transcripts).
    let tailLines: string[];
    // parsedUpToBytes: the offset through which COMPLETE lines are consumed. Seeded
    // only when the file ends on a clean newline boundary; otherwise left undefined
    // so the next poll falls back to a full read instead of starting mid-torn-line.
    let parsedUpToBytes: number | undefined;
    const incremental = (cached && !cached.dirty && !transcriptTruncated
      && cached.parsedTailLines !== undefined
      && cached.parsedUpToBytes !== undefined
      && cached.parsedUpToBytes === cached.fileSize
      && stat.size > cached.parsedUpToBytes)
      ? readFileTailIncremental(filePath, stat.size, cached.parsedTailLines, cached.parsedUpToBytes)
      : null;
    if (incremental) {
      _tailReadStatsForTest.incremental++;
      tailLines = incremental.lines;
      parsedUpToBytes = incremental.parsedUpToBytes;
    } else {
      _tailReadStatsForTest.full++;
      tailLines = readFileTail(filePath, stat.size);
      parsedUpToBytes = fileEndsWithNewline(filePath, stat.size) ? stat.size : undefined;
    }
    const last30 = tailLines.slice(-(MAX_FEED_MESSAGES * 20));

    // Find last event with type field
    let lastTypedEvent: { type: string; [key: string]: unknown } | null = null;
    for (let i = last30.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(last30[i]);
        if (parsed && typeof parsed.type === 'string') {
          lastTypedEvent = parsed as { type: string; [key: string]: unknown };
          break;
        }
      } catch {
        // skip malformed lines
      }
    }

    // The state is decided by the last entry of the conversation. Claude writes
    // bookkeeping entries (api-request, attachment, mode, …) after almost every
    // event; taking whichever entry came last made a running turn read as idle.
    const turnScan = scanTurn(last30);
    const phase = turnPhase(turnScan);
    if (turnScan.last) lastTypedEvent = turnScan.last;
    const openState = (): WorkerState => (ageSec < OPEN_TURN_MAX_SEC ? 'working' : 'waiting');

    // Pre-pass: build tool_use_id → duration map
    const toolDurations = buildToolDurations(last30);
    // Pre-pass: build tool_use_id → result map
    const toolResults = buildToolResults(last30);

    // Build unified activityFeed (messages + tools in chronological order) and extract lastMessage
    let lastMessage: string | undefined;
    let feedTruncated = false;
    const activityFeed: ActivityItem[] = [];
    const detectedPlans: Array<{ planToolUseId: string; plan: string; timestamp?: string; planStatus: 'approved' | 'rejected' | 'pending' }> = [];
    const activeMonitors: ActiveMonitor[] = [];
    const seenMonitorIds = new Set<string>();
    // ScheduleWakeup detection (backward scan): only the MOST RECENT call counts.
    // User messages after the call do NOT invalidate — a pending wakeup survives
    // user interjections and fires regardless. The fired case is covered by
    // expiry (fireAt + grace) plus the state gate (session is working while it
    // processes the fired prompt, and the badge only renders on 'waiting').
    let scheduledWakeupAt: number | undefined;
    let scheduledWakeupSetAt: number | undefined;
    let scheduledWakeupReason: string | undefined;
    let scheduleWakeupChecked = false;
    // Background-task tracking. Starts found in this window, plus the tool-use-ids
    // whose <task-notification> appeared in it. Merged against the carried-forward
    // pending map after the loop — see the merge block below.
    const backgroundStarts = new Map<string, BackgroundTask>();
    const terminatedToolUseIds = new Set<string>();
    const backgroundTaskStatuses: Record<string, string> = {};
    // Shell ids stopped with TaskStop / KillShell. A stopped task writes NO
    // <task-notification>, so without this it stays "running" until the TTL.
    const stoppedTaskIds = new Set<string>();
    // Harness-Monitor tracking, same sticky pattern, keyed by task id. Reverse
    // scan ⇒ the first event seen per task is the newest one.
    const monitorStarts = new Map<string, ActiveMonitor>();
    const endedMonitorTaskIds = new Set<string>();
    const latestMonitorEvents = new Map<string, MonitorNotification>();

    // Extract model and inputTokens from the last assistant event
    let model: string | undefined;
    let inputTokens: number | undefined;

    for (let i = last30.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(last30[i]) as {
          type?: string;
          subtype?: string;
          isCompactSummary?: boolean;
          timestamp?: string;
          compactMetadata?: { trigger?: string; preTokens?: number };
          content?: unknown;
          attachment?: { type?: string; prompt?: string; timestamp?: string; origin?: { kind?: string }; commandMode?: string };
          message?: {
            content?: string | Array<{ type?: string; text?: string; name?: string; input?: unknown }>;
            model?: string;
            usage?: { input_tokens?: number; cache_read_input_tokens?: number };
          };
        };
        // Background-task completion. Emitted three times per task (queue-operation
        // enqueue + remove, then attachment/queued_command) — the Set dedupes.
        const notifiedToolUseId = parseTaskNotificationToolUseId(parsed);
        if (notifiedToolUseId) terminatedToolUseIds.add(notifiedToolUseId);
        // Monitor events / stream end / expiry ride the same notification shapes.
        const notifXml = taskNotificationXml(parsed);
        if (notifiedToolUseId && notifXml && !backgroundTaskStatuses[notifiedToolUseId]) {
          const status = TASK_NOTIFICATION_STATUS_RE.exec(notifXml)?.[1];
          if (status) backgroundTaskStatuses[notifiedToolUseId] = status;
        }
        if (notifXml) {
          const mn = parseMonitorNotification(notifXml, parsed.timestamp ?? parsed.attachment?.timestamp);
          if (mn) {
            if (mn.kind === 'event') {
              if (!latestMonitorEvents.has(mn.taskId)) latestMonitorEvents.set(mn.taskId, mn);
            } else {
              endedMonitorTaskIds.add(mn.taskId);
            }
          }
        }
        if (parsed && parsed.type === 'system' && parsed.subtype === 'compact_boundary') {
          activityFeed.unshift({
            kind: 'compact',
            content: 'Conversation compacted',
            timestamp: parsed.timestamp,
            compactMeta: {
              trigger: parsed.compactMetadata?.trigger ?? 'auto',
              preTokens: parsed.compactMetadata?.preTokens ?? 0,
            },
          });
        }
        // Away-recap ("✳ recap: …" in the TUI). A system entry, not an assistant
        // message — without this branch it never reaches the conversation feed.
        if (parsed && parsed.type === 'system' && parsed.subtype === 'away_summary') {
          const recapText = typeof parsed.content === 'string' ? stripRecapFooter(parsed.content) : '';
          if (recapText) {
            activityFeed.unshift({ kind: 'recap', content: recapText.slice(0, MAX_CONTENT_LENGTH), timestamp: parsed.timestamp });
          }
        }
        if (parsed && (parsed.type === 'user' || parsed.type === 'assistant')) {
          const rawContent = parsed.message?.content;

          // Extract model and inputTokens from the last assistant event (first one we find scanning backwards)
          if (parsed.type === 'assistant' && model === undefined) {
            if (parsed.message?.model && parsed.message.model !== '<synthetic>') {
              model = parsed.message.model;
            }
            if (parsed.message?.usage) {
              const u = parsed.message.usage;
              inputTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
            }
          }

          if (parsed.type === 'user') {
            // User message
            let text: string | undefined;
            if (typeof rawContent === 'string') {
              text = rawContent;
            } else if (Array.isArray(rawContent)) {
              const textBlock = rawContent.find((b) => b.type === 'text');
              text = textBlock?.text;
            }
            if (text) {
              // Unwrap a teammate relay so the body renders as markdown (the raw
              // wrapper reaches the client as a raw HTML block) and tag the item
              // with its sender so the bubble can be labelled.
              const relay = parseTeammateMessage(text);
              activityFeed.unshift({
                kind: 'message',
                role: 'user',
                ...capMessage(relay ? relay.body : text),
                ...(relay ? { teammateId: relay.teammateId } : {}),
                ...(parsed.isCompactSummary ? { isCompactSummary: true } : {}),
                timestamp: parsed.timestamp,
              });
            }
          } else if (parsed.type === 'assistant') {
            // Assistant message: extract text and tool_use blocks
            const contentBlocks = Array.isArray(rawContent) ? rawContent : undefined;
            let text: string | undefined;
            if (typeof rawContent === 'string') {
              text = rawContent;
            } else if (contentBlocks) {
              // Every text block, not just the first — a multi-block message would
              // otherwise silently lose everything after block 0.
              const texts = contentBlocks
                .filter((b) => b.type === 'text' && typeof b.text === 'string')
                .map((b) => b.text as string);
              text = texts.length > 0 ? texts.join('\n\n') : undefined;
            }
            if (text) text = stripAnswerMarker(text);

            // Capture lastMessage from the most recent assistant text (first found scanning backwards)
            if (text && lastMessage === undefined) {
              lastMessage = text.slice(0, 300);
            }

            // Unshift text first (so after unshifting tools, tools appear before text in feed)
            if (text) {
              activityFeed.unshift({ kind: 'message', role: 'assistant', ...capMessage(text), timestamp: parsed.timestamp });
            }

            // Then unshift tool_use blocks (they'll appear before the text in the final order)
            if (contentBlocks) {
              for (let j = contentBlocks.length - 1; j >= 0; j--) {
                const block = contentBlocks[j];
                if (block.type === 'tool_use' && block.name) {
                  const desc = describeInput(block.input);
                  const item: ActivityItem = { kind: 'tool', toolName: block.name as string, content: desc };
                  if (block.name === 'Bash' && block.input && typeof block.input === 'object'
                      && (block.input as Record<string, unknown>).run_in_background === true) {
                    item.toolUseId = (block as Record<string, unknown>).id as string | undefined;
                  }
                  // Capture approved plans from ExitPlanMode tool_use
                  if (block.name === 'ExitPlanMode' && block.input && typeof block.input === 'object') {
                    const planText = (block.input as Record<string, unknown>).plan;
                    const toolUseId = (block as Record<string, unknown>).id as string | undefined;
                    if (typeof planText === 'string' && planText.trim().length > 0 && toolUseId) {
                      const res = toolResults.get(toolUseId);
                      let planStatus: 'approved' | 'rejected' | 'pending';
                      if (res === undefined) {
                        planStatus = 'pending';
                      } else if (!res.isError && /approved/i.test(res.content)) {
                        planStatus = 'approved';
                      } else {
                        planStatus = 'rejected';
                      }
                      detectedPlans.push({ planToolUseId: toolUseId, plan: planText, timestamp: parsed.timestamp, planStatus });
                    }
                  }
                  // Capture in-flight Monitor tool_use (no matching tool_result yet).
                  // Reverse-chronological loop: first occurrence per id wins, superseded blocks with results are skipped.
                  if (block.name === 'Monitor') {
                    const toolUseId = (block as Record<string, unknown>).id as string | undefined;
                    if (toolUseId && !seenMonitorIds.has(toolUseId)) {
                      seenMonitorIds.add(toolUseId);
                      const inp = (block.input && typeof block.input === 'object') ? block.input as Record<string, unknown> : {};
                      const target = (typeof inp.description === 'string' && inp.description)
                        || (typeof inp.shellId === 'string' && inp.shellId)
                        || (typeof inp.taskId === 'string' && inp.taskId)
                        || (typeof inp.id === 'string' && inp.id)
                        || '';
                      const until = typeof inp.until === 'string' ? inp.until : undefined;
                      const res = toolResults.get(toolUseId);
                      if (!res) {
                        // Streaming Monitor: in flight until its tool_result lands.
                        activeMonitors.push({ toolUseId, target: target as string, startedAt: parsed.timestamp, until });
                      } else if (!res.isError) {
                        // Harness Monitor: the result confirms the launch and names the
                        // task; events + the end arrive as notifications on that id.
                        const launch = MONITOR_LAUNCH_RE.exec(res.content);
                        if (launch) {
                          const taskId = launch[1];
                          const startedMs = parsed.timestamp ? Date.parse(parsed.timestamp) : NaN;
                          const timeoutMs = typeof inp.timeout_ms === 'number' ? inp.timeout_ms
                            : launch[2] ? Number(launch[2]) * 60_000
                            : MONITOR_DEFAULT_TIMEOUT_MS;
                          const expiresAt = Number.isFinite(startedMs) ? startedMs + timeoutMs : undefined;
                          if (!monitorStarts.has(taskId)) {
                            monitorStarts.set(taskId, { toolUseId, target: target as string, startedAt: parsed.timestamp, until, taskId, expiresAt });
                          }
                        }
                      }
                    }
                  }
                  // Launched background Bash. The tool_result text is the confirmation
                  // (a run_in_background input with no such result never started), and
                  // it is the only source of the shell id + output path.
                  if (block.name === 'Bash' && block.input && typeof block.input === 'object'
                      && (block.input as Record<string, unknown>).run_in_background === true) {
                    const toolUseId = (block as Record<string, unknown>).id as string | undefined;
                    const res = toolUseId ? toolResults.get(toolUseId) : undefined;
                    const m = res && !res.isError ? BACKGROUND_LAUNCH_RE.exec(res.content) : null;
                    if (toolUseId && m && !backgroundStarts.has(toolUseId)) {
                      const desc = (block.input as Record<string, unknown>).description;
                      backgroundStarts.set(toolUseId, {
                        toolUseId,
                        taskId: m[1],
                        description: typeof desc === 'string' && desc.trim()
                          ? desc
                          : commandLabel((block.input as Record<string, unknown>).command),
                        command: typeof (block.input as Record<string, unknown>).command === 'string'
                          ? ((block.input as Record<string, unknown>).command as string).slice(0, 500)
                          : undefined,
                        startedAt: parsed.timestamp ?? new Date(now).toISOString(),
                        outputFile: m[2],
                      });
                    }
                  }
                  if (block.name === 'TaskStop' || block.name === 'KillShell' || block.name === 'KillBash') {
                    const inp = (block.input && typeof block.input === 'object') ? block.input as Record<string, unknown> : {};
                    const target = typeof inp.task_id === 'string' ? inp.task_id : typeof inp.shell_id === 'string' ? inp.shell_id : undefined;
                    const res = toolResults.get((block as Record<string, unknown>).id as string);
                    if (target && res && !res.isError) stoppedTaskIds.add(target);
                  }
                  // Active ScheduleWakeup: most recent call, confirmed by a non-error
                  // tool_result, not a stop, fire time (+ grace) still ahead.
                  // delaySeconds clamped like the runtime.
                  if (block.name === 'ScheduleWakeup' && !scheduleWakeupChecked) {
                    scheduleWakeupChecked = true;
                    const inp = (block.input && typeof block.input === 'object') ? block.input as Record<string, unknown> : {};
                    const toolUseId = (block as Record<string, unknown>).id as string | undefined;
                    const res = toolUseId ? toolResults.get(toolUseId) : undefined;
                    if (inp.stop !== true && typeof inp.delaySeconds === 'number' && res && !res.isError && parsed.timestamp) {
                      const clampedDelay = Math.min(3600, Math.max(60, inp.delaySeconds));
                      const setAt = Date.parse(parsed.timestamp);
                      const fireAt = setAt + clampedDelay * 1000;
                      if (Number.isFinite(fireAt) && Date.now() < fireAt + SCHEDULED_WAKEUP_GRACE_MS) {
                        scheduledWakeupAt = fireAt;
                        scheduledWakeupSetAt = setAt;
                        scheduledWakeupReason = typeof inp.reason === 'string' ? inp.reason : undefined;
                      }
                    }
                  }
                  attachToolDetails(item, block as { name?: string; input?: unknown; id?: unknown }, toolDurations, toolResults, MAX_CONTENT_LENGTH);
                  if (parsed.timestamp) item.timestamp = parsed.timestamp;
                  activityFeed.unshift(item);
                }
              }

              // Extract thinking blocks — skip redacted and empty ones
              for (let j = 0; j < contentBlocks.length; j++) {
                const block = contentBlocks[j];
                if (block.type === 'thinking') {
                  const thinkingText = typeof (block as Record<string, unknown>).thinking === 'string' ? (block as Record<string, unknown>).thinking as string : '';
                  if (thinkingText.trim().length > 0) {
                    // Fable / Mythos ship encrypted reasoning (empty text + signature)
                    // and, separately, a one-line *visible* narration that the TUI
                    // prints inline, not collapsed. Flag it so the client shows it as
                    // text instead of behind a "Show thinking" toggle.
                    const visible = isVisibleThinkingModel(parsed.message?.model) || undefined;
                    activityFeed.unshift({
                      kind: 'thinking',
                      content: thinkingText.slice(0, MAX_CONTENT_LENGTH),
                      timestamp: parsed.timestamp,
                      ...(visible ? { visible } : {}),
                    });
                  }
                }
              }
            }
          }

          const messageCount = activityFeed.filter(x => x.kind === 'message').length;
          if (messageCount >= MAX_FEED_MESSAGES) { feedTruncated = true; break; }
        }

        // Queued (busy-typed) user messages are recorded only as attachment/queued_command,
        // never as a `user` record. Surface them as user bubbles so they aren't "eaten".
        if (parsed && parsed.type === 'attachment'
          && parsed.attachment?.type === 'queued_command'
          && parsed.attachment.origin?.kind === 'human') {
          const prompt = parsed.attachment.prompt;
          if (typeof prompt === 'string' && prompt.trim().length > 0) {
            activityFeed.unshift({
              kind: 'message',
              role: 'user',
              content: prompt.slice(0, MAX_CONTENT_LENGTH),
              timestamp: parsed.attachment.timestamp ?? parsed.timestamp,
            });
            const messageCount = activityFeed.filter(x => x.kind === 'message').length;
            if (messageCount >= MAX_FEED_MESSAGES) { feedTruncated = true; break; }
          }
        }
      } catch {
        // skip
      }
    }

    // Incrementally scan for compact_boundary events (avoids re-reading entire file)
    const { compactCount, isCompacting } = detectCompactionIncremental(filePath, stat.size);

    const lastActivity = new Date(fileModifiedMs).toISOString();

    // Detect "DONE" command: scan back for the most recent user message that is NOT a tool_result

    // Detect permission mode from the most recent source:
    // 1. Dedicated `type: "permission-mode"` entries (written at session start)
    // 2. `permissionMode` field on `type: "user"` messages (written with every user message)
    // Scan backwards — first match wins (most recent).
    let permissionMode: string | undefined;
    for (let i = last30.length - 1; i >= 0; i--) {
      try {
        const p = JSON.parse(last30[i]) as { type?: string; permissionMode?: string };
        if (p.permissionMode) {
          permissionMode = p.permissionMode;
          break;
        }
      } catch { /* skip */ }
    }

    // Determine state + stateHint (hint is used for time-only re-evaluation without I/O)
    let state: WorkerState;
    let stateHint: TranscriptCache['stateHint'] = 'none';
    let needsPermission: boolean | undefined;
    let permissionPromptText: string | undefined;
    let pendingQuestion: PendingQuestionSet | undefined;
    if (lastTypedEvent?.type === 'assistant') {
      const lastContent = lastTypedEvent.message as { content?: unknown } | undefined;
      const contentArr = Array.isArray(lastContent?.content) ? lastContent!.content as Array<{ type?: string; name?: string; input?: unknown }> : [];
      const lastBlock = contentArr.length > 0 ? contentArr[contentArr.length - 1] : undefined;
      const endsWithToolUse = lastBlock?.type === 'tool_use';

      if (endsWithToolUse) {
        const toolName = lastBlock?.name ?? '';
        // MCP tools (mcp__*) can run for minutes — don't flag as permission prompt
        const isMcpTool = toolName.startsWith('mcp__');
        // AskUserQuestion is an interactive question — shown as its own UI, not a permission prompt
        const isAskUser = toolName === 'AskUserQuestion';
        // Tools that legitimately run for a long time — don't flag as permission prompt from transcript.
        // The screen-based permissionChecker handles real prompts for these.
        const LONG_RUNNING_TOOLS = new Set(['Bash', 'execute_command', 'RunCommand', 'Agent', 'WebFetch', 'WebSearch']);
        const isLongRunning = LONG_RUNNING_TOOLS.has(toolName);

        if (isAskUser) {
          // Extract ALL questions from tool input
          const toolInput = lastBlock!.input as { questions?: Array<{ question?: string; header?: string; multiSelect?: boolean; options?: Array<{ label?: string; description?: string; preview?: string }> }> } | undefined;
          const rawQuestions = toolInput?.questions ?? [];
          const parsedQuestions: PendingQuestion[] = rawQuestions
            .filter(q => q.question)
            .map(q => ({
              question: q.question!,
              header: q.header,
              multiSelect: q.multiSelect ?? false,
              options: (q.options ?? []).map(o => ({
                label: o.label ?? '',
                description: o.description,
                preview: o.preview,
              })).filter(o => o.label),
            }));
          if (parsedQuestions.length > 0) {
            pendingQuestion = { questions: parsedQuestions };
          }
          stateHint = 'ask_user_question';
          state = ageSec < 5 ? 'working' : 'waiting';
        } else {
          stateHint = (isMcpTool || isLongRunning) ? 'tool_result' : 'tool_use';
          // Always compute permissionPromptText when a tool_use is pending, so it's
          // available in the cache when reEvalStateFromCache later sets needsPermission.
          // (The full parse may run when ageSec < 5, but re-eval fires when ageSec > 8.)
          if (toolName) {
            const toolInput = lastBlock!.input as Record<string, unknown> | undefined;
            const desc = toolInput ? describeInput(toolInput) : '';
            permissionPromptText = desc ? `${toolName}: ${desc}` : toolName;
          }
          if (phase === 'ended') {
            // The turn was closed with the call still on record (interrupted).
            stateHint = 'turn_ended';
            state = 'waiting';
          } else if (isMcpTool || isLongRunning || permissionMode === 'bypassPermissions') {
            // The tool is running: no permission prompt is possible in bypass
            // mode, and for MCP / long-running tools the screen-based
            // permissionChecker is the detector. Working until the result lands.
            stateHint = 'turn_open';
            state = openState();
          } else if (ageSec < 5) {
            state = 'working';
          } else {
            // Collapse middle band: go directly to waiting past 5s. needsPermission still
            // gates at the 8s threshold per existing heuristic.
            state = 'waiting';
            if (ageSec > 8) {
              needsPermission = permissionMode !== 'bypassPermissions' ? true : undefined;
            }
          }
        }
      } else if (phase === 'ended') {
        stateHint = 'turn_ended';
        state = 'waiting';
      } else if (phase === 'open') {
        // Thinking, or text ahead of a tool call: the turn goes on.
        stateHint = 'turn_open';
        state = openState();
      } else {
        stateHint = 'assistant_text';
        state = ageSec < 5 ? 'working' : 'waiting';
      }
    } else if (lastTypedEvent?.type === 'user') {
      const userContent = lastTypedEvent.message as { content?: unknown } | undefined;
      const userContentArr = Array.isArray(userContent?.content) ? userContent!.content as Array<{ type?: string }> : [];
      const isToolResult = userContentArr.length > 0 && userContentArr[0]?.type === 'tool_result';

      // Detect "[Request interrupted by user]" — session is waiting for new input
      const firstBlock = userContentArr[0] as { type?: string; text?: string } | undefined;
      const isInterrupted = !isToolResult && firstBlock?.type === 'text'
        && typeof firstBlock.text === 'string'
        && firstBlock.text.startsWith('[Request interrupted by user');

      if (isInterrupted) {
        stateHint = 'none';
        state = 'waiting';
      } else if (phase === 'ended') {
        stateHint = 'turn_ended';
        state = 'waiting';
      } else if (phase === 'open') {
        // A tool result or the user's message: the model owes the next step,
        // however long it thinks.
        stateHint = 'turn_open';
        state = openState();
      } else if (isToolResult) {
        stateHint = 'tool_result';
        state = ageSec < 8 ? 'working' : 'waiting';
      } else {
        stateHint = 'user_input';
        state = ageSec < 8 ? 'working' : 'waiting';
      }
    } else {
      stateHint = 'none';
      state = 'waiting';
    }

    // Evidence-based 'thinking': Claude just emitted a thinking block (within 6s).
    // Without this override, assistant messages containing thinking+text get assistant_text
    // hint and would fall through to working/waiting. Only override when ageSec is fresh.
    if ((state === 'working' || state === 'waiting') && stateHint !== 'turn_ended' && ageSec < 6 && activityFeed[0]?.kind === 'thinking') {
      state = 'thinking';
    }

    // Sticky merge for background tasks: carry the previous pending map forward,
    // add starts seen in this window, drop everything the transcript reported as
    // finished, then TTL the rest. A bounded scan cannot rebuild this — a command
    // running for hours has its launch lines far outside the tail window.
    const pendingBackgroundTasks = new Map<string, BackgroundTask>(
      transcriptTruncated ? [] : (cached?.pendingBackgroundTasks ?? []),
    );
    for (const [id, task] of backgroundStarts) {
      if (!pendingBackgroundTasks.has(id)) pendingBackgroundTasks.set(id, task);
    }
    for (const id of terminatedToolUseIds) pendingBackgroundTasks.delete(id);
    for (const [id, task] of pendingBackgroundTasks) {
      if (!stoppedTaskIds.has(task.taskId)) continue;
      pendingBackgroundTasks.delete(id);
      backgroundTaskStatuses[id] ??= 'killed';
    }
    for (const [id, task] of pendingBackgroundTasks) {
      const startedMs = task.startedAt ? Date.parse(task.startedAt) : NaN;
      if (!Number.isFinite(startedMs) || now - startedMs > BACKGROUND_TASK_TTL_MS) {
        pendingBackgroundTasks.delete(id);
        continue;
      }
      // Liveness hint: when the command last wrote. Mutated in place so the object
      // identity stays stable across parses while the mtime is unchanged.
      if (task.outputFile) {
        try {
          task.lastOutputAt = fs.statSync(task.outputFile).mtimeMs;
        } catch {
          // output file gone — keep the task, the notification is still authoritative
        }
      }
    }
    const backgroundTasks = Array.from(pendingBackgroundTasks.values());

    // Same sticky merge for harness Monitors: carry forward, add launches seen in
    // this window, drop the ones whose stream ended / expired, TTL by expiresAt,
    // then pin the newest event onto each survivor.
    const pendingMonitors = new Map<string, ActiveMonitor>(
      transcriptTruncated ? [] : (cached?.pendingMonitors ?? []),
    );
    for (const [taskId, mon] of monitorStarts) {
      if (!pendingMonitors.has(taskId)) pendingMonitors.set(taskId, mon);
    }
    for (const taskId of endedMonitorTaskIds) pendingMonitors.delete(taskId);
    for (const [taskId, mon] of pendingMonitors) {
      if (mon.expiresAt !== undefined && now > mon.expiresAt + MONITOR_EXPIRY_GRACE_MS) {
        pendingMonitors.delete(taskId);
        continue;
      }
      const ev = latestMonitorEvents.get(taskId);
      if (ev?.event !== undefined && ev.event !== mon.lastEvent) {
        pendingMonitors.set(taskId, { ...mon, lastEvent: ev.event.slice(0, 500), lastEventAt: ev.timestamp });
      }
    }
    for (const mon of pendingMonitors.values()) activeMonitors.push(mon);

    const scanSegments = gatherScanSegments(last30);
    const jiraKeys = extractJiraKeys([...scanSegments.user, ...scanSegments.created], getJiraProjectRegex());
    const prRefs = extractPrRefs(scanSegments.wide);
    const prRefsAuthored = extractPrRefs(scanSegments.prCreates);
    const branches = scanSegments.pushes.flatMap(parseGitPushOutput);
    const worktreeEvents = scanSegments.worktrees;
    const skillsUsed = unionSkillNames(extractSkillsUsed(scanSegments.user), extractSkillToolUses(last30));

    const result = {
      state,
      /** Epoch ms of the entry that left the turn open. A process started after
       *  it did not inherit the turn — stateManager checks. */
      turnOpenSince: stateHint === 'turn_open' ? turnOpenSince(turnScan) : undefined,
      lastActivity,
      lastMessage,
      activityFeed: activityFeed.length > 0 ? activityFeed : undefined,
      feedTruncated: feedTruncated || undefined,
      model,
      inputTokens,
      compactCount: compactCount > 0 ? compactCount : undefined,
      isCompacting: isCompacting || undefined,
      needsPermission: needsPermission || undefined,
      permissionPromptText,
      permissionMode,
      pendingQuestion,
      transcriptTruncated: transcriptTruncated || undefined,
      detectedPlans: detectedPlans.length > 0 ? detectedPlans : undefined,
      activeMonitors: activeMonitors.length > 0 ? activeMonitors : undefined,
      scheduledWakeupAt,
      scheduledWakeupSetAt,
      scheduledWakeupReason,
      backgroundTasks: backgroundTasks.length > 0 ? backgroundTasks : undefined,
      jiraKeys: jiraKeys.length > 0 ? jiraKeys : undefined,
      prRefs: prRefs.length > 0 ? prRefs : undefined,
      prRefsAuthored: prRefsAuthored.length > 0 ? prRefsAuthored : undefined,
      branches: branches.length > 0 ? branches : undefined,
      worktreeEvents: worktreeEvents.length > 0 ? worktreeEvents : undefined,
      skillsUsed: skillsUsed.length > 0 ? skillsUsed : undefined,
      backgroundTaskStatuses: Object.keys(backgroundTaskStatuses).length > 0 ? backgroundTaskStatuses : undefined,
    };
    transcriptCache.set(filePath, { mtimeMs: fileModifiedMs, fileSize: stat.size, fileModifiedMs, lastCheckedAt: now, stateHint, result, dirty: false, parsedTailLines: tailLines, parsedUpToBytes, pendingBackgroundTasks, pendingMonitors });
    evictTranscriptCache(now);
    return result;
  } catch {
    return {
      state: 'closed' as WorkerState,
      lastActivity: new Date().toISOString(),
    };
  }
}

/** Codex rollout lines → conversation feed (oldest first): a newest-first
 *  scan capped at `maxMessages` messages. Shared by the live tail and the
 *  "load older" page. */
function codexFeed(records: object[], maxMessages: number): {
  activityFeed: ActivityItem[];
  lastMessage?: string;
  model?: string;
  inputTokens?: number;
  contextWindow?: number;
  activeMonitors: ActiveMonitor[];
} {
  const MAX_CONTENT_LENGTH = 10000;
  let lastMessage: string | undefined;
  const activityFeed: ActivityItem[] = [];
  let model: string | undefined;
  let inputTokens: number | undefined;
  let contextWindow: number | undefined;
  const callDurations = new Map<string, number>();
  // A Codex function call and its output are separate rollout records.  Keep
  // the completed ids so a long-running Monitor is surfaced only until it
  // actually returns, just like the Claude transcript path above.
  const completedCallIds = new Set<string>();
  const callOutputs = new Map<string, { text: string; wallMs?: number; isError: boolean }>();
  for (const record of records) {
    try {
      const parsed = record as {
        type?: string;
        payload?: {
          type?: string;
          call_id?: string;
          output?: unknown;
          duration?: { secs?: number; nanos?: number };
          info?: { last_token_usage?: { input_tokens?: number }; model_context_window?: number };
        };
      };
      if (parsed.type === 'event_msg' && parsed.payload?.type === 'exec_command_end' && parsed.payload.call_id) {
        const secs = parsed.payload.duration?.secs ?? 0;
        const nanos = parsed.payload.duration?.nanos ?? 0;
        callDurations.set(parsed.payload.call_id, Math.round((secs * 1000) + (nanos / 1_000_000)));
      }
      if (parsed.type === 'response_item' && parsed.payload?.type === 'function_call_output' && parsed.payload.call_id) {
        completedCallIds.add(parsed.payload.call_id);
      }
      if (parsed.type === 'response_item'
          && (parsed.payload?.type === 'function_call_output' || parsed.payload?.type === 'custom_tool_call_output')
          && parsed.payload.call_id) {
        callOutputs.set(parsed.payload.call_id, codexOutputText(parsed.payload.output));
      }
      if (parsed.type === 'event_msg' && parsed.payload?.type === 'token_count') {
        // The newest one wins: it is the context in use now.
        const usage = parsed.payload.info?.last_token_usage;
        // Unlike Claude's, input_tokens already includes the cached ones.
        if (usage) inputTokens = usage.input_tokens ?? 0;
        contextWindow = parsed.payload.info?.model_context_window ?? contextWindow;
      }
      if (parsed.type === 'session_meta' && model === undefined) {
        const payload = parsed.payload as { model?: string } | undefined;
        model = payload?.model;
      }
    } catch {
      // skip
    }
  }

  let messageCount = 0;
  const activeMonitors: ActiveMonitor[] = [];
  const seenMonitorCallIds = new Set<string>();
  for (let i = records.length - 1; i >= 0; i--) {
    try {
      const parsed = records[i] as {
        timestamp?: string;
        type?: string;
        payload?: {
          type?: string;
          role?: string;
          phase?: string;
          message?: string;
          name?: string;
          arguments?: string;
          input?: string | Record<string, unknown>;
          call_id?: string;
          output?: string;
          status?: string;
        };
      };

      if (parsed.type === 'response_item' && parsed.payload?.type === 'message') {
        const role = parsed.payload.role;
        if (role !== 'user' && role !== 'assistant') continue;
        const blocks = Array.isArray((parsed.payload as { content?: Array<{ type?: string; text?: string }> }).content)
          ? ((parsed.payload as { content?: Array<{ type?: string; text?: string }> }).content ?? [])
          : [];
        const joined = blocks
          .map(block => block.text ?? '')
          .join('\n');
        const text = (role === 'assistant' ? stripAnswerMarker(joined) : joined).trim();
        if (!text) continue;
        if (role === 'assistant' && lastMessage === undefined) lastMessage = text.slice(0, 300);
        activityFeed.unshift({
          kind: 'message',
          role: role as 'user' | 'assistant',
          ...capMessage(text),
          timestamp: parsed.timestamp,
        });
        messageCount++;
      } else if (parsed.type === 'response_item' && (parsed.payload?.type === 'function_call' || parsed.payload?.type === 'custom_tool_call') && parsed.payload.name) {
        const item: ActivityItem = {
          kind: 'tool',
          toolName: parsed.payload.name,
          content: parsed.payload.name,
          timestamp: parsed.timestamp,
        };
        if (parsed.payload.name === 'exec' && typeof parsed.payload.input === 'string') {
          const summary = summarizeCodexExec(parsed.payload.input);
          item.toolName = summary.toolName;
          item.content = summary.content;
          item.inputJson = parsed.payload.input.slice(0, MAX_CONTENT_LENGTH);
        } else if (parsed.payload.arguments) {
          item.inputJson = parsed.payload.arguments;
          try {
            const args = JSON.parse(parsed.payload.arguments) as Record<string, unknown>;
            item.content = describeInput(args);
          } catch {
            item.content = parsed.payload.arguments.slice(0, 300);
          }
        }
        const output = parsed.payload.call_id ? callOutputs.get(parsed.payload.call_id) : undefined;
        if (output) {
          if (output.text) item.resultJson = output.text.slice(0, 2000);
          if (output.isError) item.isError = true;
        }
        const durationMs = (parsed.payload.call_id ? callDurations.get(parsed.payload.call_id) : undefined) ?? output?.wallMs;
        if (durationMs !== undefined) item.durationMs = durationMs;
        activityFeed.unshift(item);

        // Codex's tool calls use call_id rather than Claude's tool_use id.
        // Both regular and custom calls occur in rollout files; a custom
        // Monitor remains in_progress while it streams, whereas a regular
        // function call is complete once its function_call_output is logged.
        if (parsed.payload.name === 'Monitor' && parsed.payload.call_id
            && !seenMonitorCallIds.has(parsed.payload.call_id)
            && !completedCallIds.has(parsed.payload.call_id)
            && parsed.payload.status !== 'completed') {
          seenMonitorCallIds.add(parsed.payload.call_id);
          let args: Record<string, unknown> = {};
          const rawArgs = parsed.payload.arguments ?? parsed.payload.input;
          if (typeof rawArgs === 'string') {
            try { args = JSON.parse(rawArgs) as Record<string, unknown>; } catch { /* best effort */ }
          } else if (rawArgs && typeof rawArgs === 'object') {
            args = rawArgs;
          }
          const target = (typeof args.target === 'string' && args.target)
            || (typeof args.threadName === 'string' && args.threadName)
            || (typeof args.threadId === 'string' && args.threadId)
            || (typeof args.id === 'string' && args.id)
            || '';
          const until = typeof args.until === 'string' ? args.until : undefined;
          activeMonitors.push({ toolUseId: parsed.payload.call_id, target, startedAt: parsed.timestamp, until });
        }
      } else if (parsed.type === 'event_msg' && parsed.payload?.type === 'agent_message' && parsed.payload.message && lastMessage === undefined) {
        lastMessage = stripAnswerMarker(parsed.payload.message).slice(0, 300);
      }

      if (messageCount >= maxMessages) break;
    } catch {
      // skip
    }
  }
  return { activityFeed, lastMessage, model, inputTokens, contextWindow, activeMonitors };
}
/** Antigravity (`agy`) transcript → state + feed. Cached like the others; the
 *  open-turn state is re-evaluated from time alone between file changes. */
function readAntigravityTranscriptState(filePath: string): ReturnType<typeof readCodexTranscriptState> & {
  backgroundTasks?: BackgroundTask[];
  backgroundTaskStatuses?: Record<string, string>;
  scheduledWakeupAt?: number;
  scheduledWakeupSetAt?: number;
  scheduledWakeupReason?: string;
} {
  try {
    const now = Date.now();
    const cached = transcriptCache.get(filePath);
    const stat = fs.statSync(filePath);
    if (cached && !cached.dirty && cached.mtimeMs === stat.mtimeMs && cached.fileSize === stat.size) {
      cached.lastCheckedAt = now;
      const reEval = reEvalStateFromCache(cached);
      // A schedule's next run passes with no new step when agy is gone: drop the badge then.
      const scheduledWakeupAt = reEvalScheduledWakeup(cached.result.scheduledWakeupAt);
      if (reEval.state !== cached.result.state || scheduledWakeupAt !== cached.result.scheduledWakeupAt) {
        cached.result = {
          ...cached.result, state: reEval.state, scheduledWakeupAt,
          scheduledWakeupSetAt: scheduledWakeupAt ? cached.result.scheduledWakeupSetAt : undefined,
          scheduledWakeupReason: scheduledWakeupAt ? cached.result.scheduledWakeupReason : undefined,
        };
      }
      return cached.result;
    }
    const lines = readFileTail(filePath, stat.size);
    const steps = parseAntigravityLines(lines);
    // …/<conversation>/.system_generated/logs/transcript_full.jsonl → …/.system_generated/tasks
    const background = antigravityBackground(steps, path.join(path.dirname(path.dirname(filePath)), 'tasks'), now);
    const { activityFeed, lastMessage, model, inputTokens } = antigravityFeed(steps, 100, background.notes);
    const open = antigravityTurnOpen(steps);
    const pendingQuestion = antigravityPendingQuestion(steps);
    const stateHint: TranscriptCache['stateHint'] = open ? 'turn_open' : steps.length > 0 ? 'turn_ended' : 'none';
    const ageSec = (now - stat.mtimeMs) / 1000;
    const sched = background.schedule;
    // Grace like Claude's ScheduleWakeup: a run lands a few seconds late.
    const scheduledWakeupAt = sched?.fireAt !== undefined && now < sched.fireAt + SCHEDULED_WAKEUP_GRACE_MS ? sched.fireAt : undefined;
    const userTexts = activityFeed
      .filter(i => i.kind === 'message' && i.role === 'user' && !i.content.startsWith('<task-notification>'))
      .map(i => i.content);
    const allTexts = activityFeed.map(i => [i.content, i.resultJson ?? ''].join('\n'));
    const jiraKeys = extractJiraKeys(userTexts, getJiraProjectRegex());
    const prRefs = extractPrRefs(allTexts);
    const result = {
      state: (open && ageSec < OPEN_TURN_MAX_SEC ? 'working' : 'waiting') as WorkerState,
      lastActivity: new Date(stat.mtimeMs).toISOString(),
      lastMessage,
      activityFeed: activityFeed.length > 0 ? activityFeed : undefined,
      model,
      inputTokens,
      jiraKeys: jiraKeys.length > 0 ? jiraKeys : undefined,
      prRefs: prRefs.length > 0 ? prRefs : undefined,
      pendingQuestion,
      backgroundTasks: background.tasks.length > 0 ? background.tasks : undefined,
      backgroundTaskStatuses: Object.keys(background.statuses).length > 0 ? background.statuses : undefined,
      scheduledWakeupAt,
      scheduledWakeupSetAt: scheduledWakeupAt && sched && Number.isFinite(sched.setAt) ? sched.setAt : undefined,
      scheduledWakeupReason: scheduledWakeupAt && sched
        ? `Schedule ${sched.done}${sched.max ? `/${sched.max}` : ''}: ${sched.prompt.replace(/\s+/g, ' ').slice(0, 80)}`
        : undefined,
    };
    transcriptCache.set(filePath, { mtimeMs: stat.mtimeMs, fileSize: stat.size, fileModifiedMs: stat.mtimeMs, lastCheckedAt: now, stateHint, result, dirty: false });
    evictTranscriptCache(now);
    return result;
  } catch {
    return { state: 'waiting', lastActivity: new Date().toISOString() };
  }
}

/** Lines of a Codex rollout the feed is built from. */
const CODEX_TAIL_LINES = 2000;

/** Codex event_msg kinds that codexFeed / the state scan read. */
const CODEX_USED_EVENTS = new Set(['exec_command_end', 'token_count', 'task_complete', 'agent_message']);

/** Drop what no reader uses before a record is kept in memory: screenshots inside
 *  tool outputs, encrypted reasoning, compaction snapshots. They make up most of
 *  a rollout's bytes. Every record keeps its place, so line counts stay the same. */
function slimCodexRecord(record: object): object {
  const r = record as { type?: string; timestamp?: string; payload?: { type?: string; content?: unknown; output?: unknown } };
  const p = r.payload;
  const keepText = (v: unknown): unknown => (Array.isArray(v)
    ? v.map(b => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text !== 'string' ? { type: (b as { type?: unknown }).type } : b))
    : v);
  if (r.type === 'session_meta') return r;
  if (r.type === 'event_msg' && p?.type && CODEX_USED_EVENTS.has(p.type)) return r;
  if (r.type === 'response_item' && p && p.type !== 'reasoning') {
    if (Array.isArray(p.output)) return { ...r, payload: { ...p, output: keepText(p.output) } };
    if (Array.isArray(p.content)) return { ...r, payload: { ...p, content: keepText(p.content) } };
    return r;
  }
  return { type: r.type, timestamp: r.timestamp, payload: { type: p?.type } };
}

/**
 * The decoded tail of a Codex rollout. When the file only grew, just the new bytes
 * are read and decoded. A full read is expensive here: single tool outputs run to
 * hundreds of KB, so readFileTail widens its window up to 32 MB to find enough
 * lines — on every update, blocking the event loop that carries terminal bytes.
 *
 * Claude's readFileTailIncremental does not fit: it gives up when the 2 MB window
 * holds under TARGET_LINES lines, which is the normal case for Codex.
 */
function readCodexRecords(filePath: string, fileSize: number, cached: TranscriptCache | undefined): {
  records: object[]; parsedUpToBytes?: number;
} {
  const from = cached?.parsedUpToBytes;
  if (cached && !cached.dirty && cached.codexRecords && from !== undefined && from > 0
      && fileSize > from && fileSize >= cached.fileSize
      // A long gap (server busy, session resumed) is cheaper to re-read in one go.
      && fileSize - from <= MAX_TAIL_BYTES) {
    const buf = Buffer.alloc(fileSize - from);
    const fd = fs.openSync(filePath, 'r');
    let bytes: number;
    try { bytes = fs.readSync(fd, buf, 0, buf.length, from); } finally { fs.closeSync(fd); }
    // A line still being written has no newline yet: leave it for the next read.
    const end = buf.lastIndexOf(0x0a, bytes - 1) + 1;
    const added = end > 0 ? Array.from(parseRecords(buf.toString('utf-8', 0, end).split('\n')), slimCodexRecord) : [];
    _tailReadStatsForTest.incremental++;
    return {
      records: added.length > 0 ? cached.codexRecords.concat(added).slice(-CODEX_TAIL_LINES) : cached.codexRecords,
      parsedUpToBytes: from + end,
    };
  }
  _tailReadStatsForTest.full++;
  const lines = readFileTail(filePath, fileSize).slice(-CODEX_TAIL_LINES);
  return {
    records: Array.from(parseRecords(lines), slimCodexRecord),
    parsedUpToBytes: fileEndsWithNewline(filePath, fileSize) ? fileSize : undefined,
  };
}

function readCodexTranscriptState(filePath: string): {
  state: WorkerState;
  lastActivity: string;
  lastMessage?: string;
  activityFeed?: ActivityItem[];
  model?: string;
  inputTokens?: number;
  contextWindow?: number;
  compactCount?: number;
  isCompacting?: boolean;
  needsPermission?: boolean;
  permissionPromptText?: string;
  permissionMode?: string;
  pendingQuestion?: PendingQuestionSet;
  activeMonitors?: ActiveMonitor[];
  jiraKeys?: string[];
  prRefs?: string[];
  prRefsAuthored?: string[];
  branches?: string[];
  worktreeEvents?: WorktreeEvent[];
} {
  try {
    const now = Date.now();
    const cached = transcriptCache.get(filePath);
    if (cached && !cached.dirty && (now - cached.lastCheckedAt) < MIN_STAT_INTERVAL_MS) {
      const reEval = reEvalStateFromCache(cached);
      if (reEval.state !== cached.result.state || reEval.needsPermission !== cached.result.needsPermission) {
        cached.result = { ...cached.result, state: reEval.state, needsPermission: reEval.needsPermission };
      }
      return cached.result;
    }

    const stat = fs.statSync(filePath);
    const fileModifiedMs = stat.mtimeMs;
    if (cached && !cached.dirty && cached.mtimeMs === fileModifiedMs && cached.fileSize === stat.size) {
      cached.lastCheckedAt = now;
      cached.fileModifiedMs = fileModifiedMs;
      const reEval = reEvalStateFromCache(cached);
      if (reEval.state !== cached.result.state || reEval.needsPermission !== cached.result.needsPermission) {
        cached.result = { ...cached.result, state: reEval.state, needsPermission: reEval.needsPermission };
      }
      return cached.result;
    }

    const ageSec = (now - fileModifiedMs) / 1000;
    const MAX_FEED_MESSAGES = 100;
    const MAX_CONTENT_LENGTH = 10000;
    // Decode the bounded tail once per refresh. Repeated synchronous JSON parsing
    // here delays PTY input for every live terminal on the server event loop.
    const { records, parsedUpToBytes } = readCodexRecords(filePath, stat.size, cached);
    const { lastMessage, activityFeed, model, inputTokens, contextWindow, activeMonitors } = codexFeed(records, MAX_FEED_MESSAGES);
    let stateHint: TranscriptCache['stateHint'] = 'none';
    let state: WorkerState = 'waiting';


    for (let i = records.length - 1; i >= 0; i--) {
      try {
        const parsed = records[i] as {
          type?: string;
          payload?: { type?: string; role?: string; phase?: string };
        };
        if (parsed.type === 'response_item' && parsed.payload?.type === 'function_call') {
          stateHint = 'tool_use';
          state = ageSec < 8 ? 'working' : 'waiting';
          break;
        }
        if (parsed.type === 'response_item' && parsed.payload?.type === 'reasoning') {
          stateHint = 'codex_reasoning';
          state = ageSec < 6 ? 'thinking' : 'working';
          break;
        }
        if (parsed.type === 'response_item' && parsed.payload?.type === 'function_call_output') {
          stateHint = 'tool_result';
          state = ageSec < 8 ? 'working' : 'waiting';
          break;
        }
        if (parsed.type === 'response_item' && parsed.payload?.type === 'message') {
          if (parsed.payload.role === 'user') {
            stateHint = 'user_input';
            state = ageSec < 8 ? 'working' : 'waiting';
          } else if (parsed.payload.role === 'assistant') {
            stateHint = 'assistant_text';
            state = 'waiting';
          }
          break;
        }
        if (parsed.type === 'event_msg' && parsed.payload?.type === 'task_complete') {
          stateHint = 'assistant_text';
          state = 'waiting';
          break;
        }
      } catch {
        // skip
      }
    }

    const codexSegments = scanRecords(records);
    const jiraKeys = extractJiraKeys([...codexSegments.user, ...codexSegments.created], getJiraProjectRegex());
    const prRefs = extractPrRefs(codexSegments.wide);
    const prRefsAuthored = extractPrRefs(codexSegments.prCreates);
    const branches = codexSegments.pushes.flatMap(parseGitPushOutput);
    const worktreeEvents = codexSegments.worktrees;

    const result = {
      state,
      lastActivity: new Date(fileModifiedMs).toISOString(),
      lastMessage,
      activityFeed: activityFeed.length > 0 ? activityFeed : undefined,
      model,
      inputTokens,
      contextWindow,
      activeMonitors: activeMonitors.length > 0 ? activeMonitors : undefined,
      jiraKeys: jiraKeys.length > 0 ? jiraKeys : undefined,
      prRefs: prRefs.length > 0 ? prRefs : undefined,
      prRefsAuthored: prRefsAuthored.length > 0 ? prRefsAuthored : undefined,
      branches: branches.length > 0 ? branches : undefined,
      worktreeEvents: worktreeEvents.length > 0 ? worktreeEvents : undefined,
    };
    transcriptCache.set(filePath, { mtimeMs: fileModifiedMs, fileSize: stat.size, fileModifiedMs, lastCheckedAt: now, stateHint, result, dirty: false, codexRecords: records, parsedUpToBytes });
    evictTranscriptCache(now);
    return result;
  } catch {
    return {
      state: 'closed',
      lastActivity: new Date().toISOString(),
    };
  }
}

/** filePath → resolved slug. `slug` is stamped on the transcript once and never
 *  changes for that file, so a hit is permanent. Misses record the size scanned
 *  and the time, because a slug-less transcript is the case that would otherwise
 *  re-read the whole file forever. */
const slugCache = new Map<string, { slug: string | undefined; scannedSize: number; scannedAt: number }>();
/** How long a "no slug in this file" verdict stands before the growing tail is
 *  re-checked. The slug lands within the first few hundred records or not at all. */
const SLUG_MISS_TTL_MS = 60_000;

/** Read the session slug out of a transcript.
 *
 *  PERFORMANCE: this reads and JSON.parses the file line by line until it finds a
 *  `slug` field, which in a real transcript is several hundred records in (line
 *  ~590 of an 8.6MB file is typical). It is called from BOTH `addOrUpdate` (every
 *  chokidar event) and `refreshTranscript` (every 3s poll), so uncached it was
 *  4% of server CPU — synchronous, on the thread that also carries PTY bytes.
 *  Cached, the scan runs at most once per file. */
export function readSlug(filePath: string): string | undefined {
  if (isForeignTranscript(filePath)) return undefined;

  let size = 0;
  try {
    size = fs.statSync(filePath).size;
  } catch {
    return undefined;
  }

  const cached = slugCache.get(filePath);
  if (cached) {
    // A found slug is final.
    if (cached.slug !== undefined) return cached.slug;
    // Shrinkage means the file was rewritten (/clear in a --resume'd session) —
    // the old verdict is about a file that no longer exists. Otherwise hold the
    // miss until it goes stale AND the file has actually grown.
    if (size >= cached.scannedSize
        && (size === cached.scannedSize || Date.now() - cached.scannedAt < SLUG_MISS_TTL_MS)) {
      return undefined;
    }
  }

  let slug: string | undefined;
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n');
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      // Cheap reject before the parse: the overwhelming majority of records have
      // no slug field at all, and JSON.parse of a 100KB assistant message is not free.
      if (line.indexOf('"slug"') < 0) continue;
      try {
        const parsed = JSON.parse(line) as { slug?: string };
        if (parsed.slug && typeof parsed.slug === 'string') {
          slug = parsed.slug;
          break;
        }
      } catch {
        // skip
      }
    }
  } catch {
    // ignore
  }
  slugCache.set(filePath, { slug, scannedSize: size, scannedAt: Date.now() });
  return slug;
}

export function readProposedName(sessionId: string, transcriptPath: string): string | undefined {
  const cached = proposedNameCache.get(sessionId);
  if (cached !== undefined) return cached;

  // Strategy 0: authoritative customTitle header in transcript (set at spawn
  // via --name). Strip ___OVR:/___BRG: markers. This is the most reliable
  // source — survives PID file deletion on session close.
  if (isAntigravityTranscriptPath(transcriptPath)) return undefined;
  if (!isCodexTranscript(transcriptPath)) {
    try {
      const fd = fs.openSync(transcriptPath, 'r');
      try {
        const buf = Buffer.alloc(2048);
        const bytesRead = fs.readSync(fd, buf, 0, 2048, 0);
        const firstChunk = buf.toString('utf-8', 0, bytesRead);
        const firstLine = firstChunk.split('\n')[0];
        if (firstLine && firstLine.trim()) {
          try {
            const parsed = JSON.parse(firstLine) as { type?: string; customTitle?: string };
            if (parsed.type === 'custom-title' && typeof parsed.customTitle === 'string') {
              let title = parsed.customTitle;
              if (title.includes('___OVR:')) title = title.split('___OVR:')[0];
              if (title.includes('___BRG:')) title = title.split('___BRG:')[0];
              title = title.trim();
              if (title.length > 0 && !title.startsWith('<local-command-caveat')) {
                proposedNameCache.set(sessionId, title);
                return title;
              }
            }
          } catch { /* not valid JSON — fall through */ }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch { /* transcript unreadable — fall through */ }
  }

  if (isCodexTranscript(transcriptPath)) {
    try {
      const fd = fs.openSync(transcriptPath, 'r');
      let content = '';
      try {
        const stat = fs.fstatSync(fd);
        const readSize = Math.min(stat.size, 64 * 1024);
        const buf = Buffer.alloc(readSize);
        fs.readSync(fd, buf, 0, readSize, 0);
        content = buf.toString('utf-8');
      } finally {
        fs.closeSync(fd);
      }
      const lines = content.split('\n').filter((line) => line.trim().length > 0);
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as {
            type?: string;
            payload?: { type?: string; role?: string; content?: Array<{ text?: string }> };
          };
          if (parsed.type !== 'response_item' || parsed.payload?.type !== 'message' || parsed.payload.role !== 'user') continue;
          const text = (parsed.payload.content ?? []).map(block => block.text ?? '').join(' ').replace(/\s+/g, ' ').trim();
          if (!text || text.startsWith('<environment_context>')) continue;
          const result = text.slice(0, 50);
          proposedNameCache.set(sessionId, result);
          return result;
        } catch {
          // skip
        }
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  // Strategy 1: first meaningful task subject from ~/.claude/tasks/{sessionId}/
  const tasksDir = path.join(os.homedir(), '.claude', 'tasks', sessionId);
  try {
    if (fs.existsSync(tasksDir)) {
      // Read task files 1.json, 2.json, ... until we find a non-deleted one with a subject
      for (let i = 1; i <= 10; i++) {
        const taskPath = path.join(tasksDir, `${i}.json`);
        if (!fs.existsSync(taskPath)) continue;
        try {
          const task = JSON.parse(fs.readFileSync(taskPath, 'utf-8')) as {
            subject?: string;
            status?: string;
          };
          if (task.subject && task.status !== 'deleted') {
            // Truncate to 50 chars
            const result = task.subject.slice(0, 50);
            proposedNameCache.set(sessionId, result);
            return result;
          }
        } catch {
          // skip
        }
      }
    }
  } catch {
    // ignore
  }

  // Strategy 2: first user message from transcript (only read first 64KB — the first message is near the top)
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    let content: string;
    try {
      const stat = fs.fstatSync(fd);
      const readSize = Math.min(stat.size, 64 * 1024);
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, 0);
      content = buf.toString('utf-8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = content.split('\n').filter((l) => l.trim().length > 0);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as {
          type?: string;
          message?: {
            content?: string | Array<{ type?: string; text?: string }>;
          };
        };
        if (parsed.type === 'user') {
          const content = parsed.message?.content;
          let text: string | undefined;
          if (typeof content === 'string') {
            text = content;
          } else if (Array.isArray(content)) {
            const block = content.find((b) => b.type === 'text');
            text = block?.text;
          }
          if (text) {
            // A teammate-relayed prompt is wrapped in <teammate-message …>; the
            // wrapper alone is longer than the 50-char budget, so naming from the
            // raw text yields `<teammate-message teammate_id="team-lead"> Commu`.
            // Name from the body — the sender is surfaced separately, see readTeammateId.
            const cleaned = unwrapTeammateMessage(text).replace(/\s+/g, ' ').trim();
            if (cleaned.length > 5) {
              const result = cleaned.slice(0, 50);
              proposedNameCache.set(sessionId, result);
              return result;
            }
          }
        }
      } catch {
        // skip
      }
    }
  } catch {
    // ignore
  }

  return undefined;
}

export interface TeammateInfo {
  /** teammate_id of the sender of the hand-off — usually the role "team-lead". */
  teammateId: string;
  /** This session's own name in the team (`agentName`, e.g. "impl-2840"). */
  teammateName?: string;
  /** sessionId of the team's lead, from `~/.claude/teams/<teamName>/config.json`. */
  teamLeadSessionId?: string;
}

/** `leadSessionId` from the team config, or undefined when it is missing or unreadable. */
function readTeamLeadSessionId(teamName: string): string | undefined {
  try {
    const configPath = path.join(os.homedir(), '.claude', 'teams', teamName, 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as { leadSessionId?: unknown };
    return typeof config.leadSessionId === 'string' ? config.leadSessionId : undefined;
  } catch {
    return undefined;
  }
}

/** The teammate_id of the lead driving this session, or undefined for an ordinary one. */
export function readTeammateId(sessionId: string, transcriptPath: string): string | undefined {
  return readTeammate(sessionId, transcriptPath)?.teammateId;
}

/**
 * Who drives this session when it is a Claude Code teammate, or undefined for an ordinary one.
 *
 * Head-read, not tail-read: a teammate session's FIRST user message is the lead's
 * task hand-off, and the tail window loses it within a few turns. Cached per
 * sessionId (cleared by clearSessionCaches) so the per-tick cost is a Map lookup.
 */
export function readTeammate(sessionId: string, transcriptPath: string): TeammateInfo | undefined {
  const cached = teammateIdCache.get(sessionId);
  if (cached !== undefined) return cached ?? undefined;
  if (isForeignTranscript(transcriptPath)) {
    teammateIdCache.set(sessionId, null);
    return undefined;
  }

  let info: TeammateInfo | null = null;
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    let content: string;
    try {
      const stat = fs.fstatSync(fd);
      const readSize = Math.min(stat.size, 64 * 1024);
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, 0);
      content = buf.toString('utf-8');
    } finally {
      fs.closeSync(fd);
    }
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      let parsed: {
        type?: string;
        teamName?: string;
        agentName?: string;
        message?: { content?: string | Array<{ type?: string; text?: string }> };
      };
      try { parsed = JSON.parse(line) as typeof parsed; } catch { continue; }
      if (parsed.type !== 'user') continue;
      const raw = parsed.message?.content;
      const text = typeof raw === 'string'
        ? raw
        : Array.isArray(raw) ? raw.find(b => b.type === 'text')?.text : undefined;
      if (!text?.trim()) continue;
      // First substantive user turn decides. A teammate hand-off is always first;
      // anything else means this session is driven by a human.
      const teammateId = parseTeammateMessage(text)?.teammateId;
      if (teammateId) {
        info = {
          teammateId,
          ...(parsed.agentName ? { teammateName: parsed.agentName } : {}),
          ...(parsed.teamName ? { teamLeadSessionId: readTeamLeadSessionId(parsed.teamName) } : {}),
        };
      }
      break;
    }
  } catch {
    // transcript unreadable — treat as not-a-teammate, but don't cache the miss
    return undefined;
  }

  teammateIdCache.set(sessionId, info);
  return info ?? undefined;
}

export function readSubagents(cwd: string, sessionId: string, transcriptPath?: string | null): Subagent[] {
  if (cwd.replace(/\\/g, '/').includes('/.codex/')) return [];
  // Prefer deriving the path from the already-resolved transcriptPath (avoids cwdToSlug
  // stripping the leading dash that Claude Code uses in project directory names).
  const subagentsDir = transcriptPath
    ? path.join(path.dirname(transcriptPath), sessionId, 'subagents')
    : path.join(os.homedir(), '.claude', 'projects', cwdToSlug(cwd), sessionId, 'subagents');

  const TEN_MINUTES_MS = 10 * 60 * 1000;
  const subagents: Subagent[] = [];

  try {
    if (!fs.existsSync(subagentsDir)) {
      return subagents;
    }

    const dirStat = fs.statSync(subagentsDir);
    const dirMtime = dirStat.mtimeMs;
    let agentIds: string[];
    const dirCached = subagentsDirCache.get(subagentsDir);
    if (dirCached && dirCached.mtimeMs === dirMtime) {
      agentIds = dirCached.agentIds;
    } else {
      const entries = fs.readdirSync(subagentsDir);
      const idSet = new Set<string>();
      for (const entry of entries) {
        if (entry.endsWith('.meta.json')) idSet.add(entry.replace(/\.meta\.json$/, ''));
        else if (entry.endsWith('.jsonl')) idSet.add(entry.replace(/\.jsonl$/, ''));
      }
      agentIds = [...idSet];
      subagentsDirCache.set(subagentsDir, { mtimeMs: dirMtime, agentIds });
    }

    for (const agentId of agentIds) {
      try {
        const metaPath = path.join(subagentsDir, `${agentId}.meta.json`);
        let agentType = 'unknown';
        let description = '';

        if (fs.existsSync(metaPath)) {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as {
            agentType?: string;
            description?: string;
          };
          agentType = meta.agentType ?? 'unknown';
          description = meta.description ?? '';
        }

        const transcriptFile = path.join(subagentsDir, `${agentId}.jsonl`);
        let state: WorkerState = 'closed';
        let lastActivity = new Date().toISOString();
        let activityFeed: import('../types.js').ActivityItem[] | undefined;
        let model: string | undefined;

        if (fs.existsSync(transcriptFile)) {
          // Skip expensive transcript read for old subagents (>10min)
          try {
            const tStat = fs.statSync(transcriptFile);
            if (Date.now() - tStat.mtimeMs > TEN_MINUTES_MS) {
              continue; // will be filtered out anyway
            }
          } catch { /* proceed to read */ }
          const result = readTranscriptState(transcriptFile);
          state = result.state;
          lastActivity = result.lastActivity;
          activityFeed = result.activityFeed;
          model = result.model;
        }

        subagents.push({
          agentId,
          agentType,
          description,
          state,
          lastActivity,
          activityFeed,
          model,
        });
      } catch {
        // skip this subagent
      }
    }
  } catch {
    // ignore directory read errors
  }

  const now = Date.now();
  return subagents.filter((s) => {
    if (s.state === 'working' || s.state === 'thinking') return true;
    const age = now - new Date(s.lastActivity).getTime();
    return age < TEN_MINUTES_MS;
  });
}

/**
 * Read activity items from a transcript JSONL that occurred BEFORE a given timestamp.
 * Used by the search tab to load earlier conversation context when the feed is trimmed.
 */
export function readActivityBefore(filePath: string, beforeTimestamp: string, limit = 50): { items: ActivityItem[]; hasMore: boolean } {
  if (isAntigravityTranscriptPath(filePath)) {
    // Small files: parse it all, keep what precedes the timestamp.
    try {
      const steps = parseAntigravityLines(fs.readFileSync(filePath, 'utf-8').split('\n'));
      const before = Date.parse(beforeTimestamp);
      const older = steps.filter(st => !st.created_at || Date.parse(st.created_at) < before);
      const all = antigravityFeed(older, Number.MAX_SAFE_INTEGER).activityFeed;
      const items = antigravityFeed(older, limit).activityFeed;
      return { items, hasMore: items.length < all.length };
    } catch { return { items: [], hasMore: false }; }
  }
  // Parse the tail of the lines before the timestamp (reverse scan, same
  // logic as readTranscriptState). Streamed: no size cap on the transcript.
  const windowSize = limit * 20;
  let window: string[];
  let hasMoreBefore: boolean;
  try {
    const { lines, total } = readLinesBefore(filePath, beforeTimestamp, windowSize);
    window = lines;
    hasMoreBefore = total > windowSize;
  } catch { return { items: [], hasMore: false }; }
  if (window.length === 0) return { items: [], hasMore: false };
  if (isCodexTranscript(filePath)) {
    const { activityFeed: items } = codexFeed(Array.from(parseRecords(window)), limit);
    const messages = items.filter(it => it.kind === 'message').length;
    return { items, hasMore: hasMoreBefore || messages >= limit };
  }
  const MAX_CONTENT = 10000;
  const activityFeed: ActivityItem[] = [];
  let messageCount = 0;
  let hitLimit = false;
  // Same pre-pass as the live tail, so older tool rows expand to args/result.
  // A result past the window's end (already in the loaded feed) is not found —
  // that row still shows its args.
  const toolDurations = buildToolDurations(window);
  const toolResults = buildToolResults(window);

  for (let i = window.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(window[i]) as {
        type?: string;
        subtype?: string;
        content?: unknown;
        timestamp?: string;
        attachment?: { type?: string; prompt?: string; timestamp?: string; origin?: { kind?: string } };
        message?: {
          content?: string | Array<{ type?: string; text?: string; name?: string; input?: unknown }>;
        };
      };

      if (parsed.type === 'system' && parsed.subtype === 'away_summary') {
        const recapText = typeof parsed.content === 'string' ? stripRecapFooter(parsed.content) : '';
        if (recapText) {
          activityFeed.unshift({ kind: 'recap', content: recapText.slice(0, MAX_CONTENT), timestamp: parsed.timestamp });
        }
      } else if (parsed.type === 'attachment'
        && parsed.attachment?.type === 'queued_command'
        && parsed.attachment.origin?.kind === 'human') {
        const prompt = parsed.attachment.prompt;
        if (typeof prompt === 'string' && prompt.trim().length > 0) {
          activityFeed.unshift({ kind: 'message', role: 'user', content: prompt.slice(0, MAX_CONTENT), timestamp: parsed.attachment.timestamp ?? parsed.timestamp });
          messageCount++;
        }
      } else if (parsed.type === 'user') {
        const rawContent = parsed.message?.content;
        let text: string | undefined;
        if (typeof rawContent === 'string') text = rawContent;
        else if (Array.isArray(rawContent)) {
          const tb = rawContent.find(b => b.type === 'text');
          text = (tb as { text?: string })?.text;
        }
        if (text) text = stripAnswerMarker(text);
        if (text) {
          activityFeed.unshift({ kind: 'message', role: 'user', content: text.slice(0, MAX_CONTENT), timestamp: parsed.timestamp });
          messageCount++;
        }
      } else if (parsed.type === 'assistant') {
        const rawContent = parsed.message?.content;
        const contentBlocks = Array.isArray(rawContent) ? rawContent as Array<{ type?: string; text?: string; name?: string; input?: unknown }> : undefined;
        let text: string | undefined;
        if (typeof rawContent === 'string') text = rawContent;
        else if (contentBlocks) {
          const tb = contentBlocks.find(b => b.type === 'text');
          text = (tb as { text?: string })?.text;
        }
        if (text) {
          activityFeed.unshift({ kind: 'message', role: 'assistant', content: text.slice(0, MAX_CONTENT), timestamp: parsed.timestamp });
          messageCount++;
        }
        if (contentBlocks) {
          for (let j = contentBlocks.length - 1; j >= 0; j--) {
            const block = contentBlocks[j] as { type?: string; name?: string; input?: unknown; id?: string };
            if (block.type === 'tool_use' && block.name) {
              const isBackgroundBash = block.name === 'Bash' && !!block.input && typeof block.input === 'object'
                && (block.input as Record<string, unknown>).run_in_background === true;
              const item: ActivityItem = {
                kind: 'tool', toolName: block.name as string, content: describeInput(block.input), timestamp: parsed.timestamp,
                ...(isBackgroundBash && block.id ? { toolUseId: block.id } : {}),
              };
              attachToolDetails(item, block, toolDurations, toolResults, MAX_CONTENT);
              activityFeed.unshift(item);
            }
          }
        }
      }

      if (messageCount >= limit) { hitLimit = true; break; }
    } catch { /* skip malformed */ }
  }

  return { items: activityFeed, hasMore: hasMoreBefore || hitLimit };
}
