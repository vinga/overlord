import type { ActivityItem, WorkerState } from '../types.js';

/**
 * Antigravity CLI (`agy`) transcript → Overlord feed and state.
 *
 * `transcript_full.jsonl` holds one JSON line per step, appended when the step
 * is DONE:
 *   USER_INPUT        your message, wrapped in <USER_REQUEST>…</USER_REQUEST>
 *                     plus an <ADDITIONAL_METADATA> block agy adds
 *   PLANNER_RESPONSE  the model's turn: `content` (text) and/or `tool_calls`
 *   GENERIC           a tool's output, in the order of the calls before it
 * Unknown step types are skipped, so a format change degrades to a thinner
 * feed rather than a broken one.
 */

interface AgyStep {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
}

const MAX_CONTENT = 10_000;
const MAX_RESULT = 2_000;

export function parseAntigravityLines(lines: readonly string[]): AgyStep[] {
  const steps: AgyStep[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const step = JSON.parse(line) as AgyStep;
      if (step && typeof step.type === 'string') steps.push(step);
    } catch {
      // a half-written last line, or not ours
    }
  }
  return steps;
}

/** The words you typed, without agy's wrapper and metadata. */
export function antigravityUserText(content: string): string {
  const m = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (m) return m[1].trim();
  return content.replace(/<ADDITIONAL_METADATA>[\s\S]*?(<\/ADDITIONAL_METADATA>|$)/g, '').trim();
}

/** Tool output without its "Created At / Completed At" header, plus its duration. */
function toolOutput(content: string): { text: string; durationMs?: number; isError: boolean } {
  const created = content.match(/^Created At: (\S+)/m)?.[1];
  const completed = content.match(/^Completed At: (\S+)/m)?.[1];
  const text = content.replace(/^Created At: .*\n?/m, '').replace(/^Completed At: .*\n?/m, '').trim();
  let durationMs: number | undefined;
  if (created && completed) {
    const d = Date.parse(completed) - Date.parse(created);
    if (Number.isFinite(d) && d >= 0) durationMs = d;
  }
  const exit = text.match(/exited with code (-?\d+)/);
  const isError = (!!exit && exit[1] !== '0') || /^(error|failed)\b/i.test(text);
  return { text, durationMs, isError };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** agy's tool call → the tool names and input keys the feed already renders. */
function toolItem(name: string, args: Record<string, unknown>, timestamp?: string): ActivityItem {
  const path = str(args.Path) ?? str(args.AbsolutePath) ?? str(args.TargetFile) ?? str(args.File);
  const summary = str(args.toolSummary);
  const base = { kind: 'tool' as const, timestamp };
  switch (name) {
    case 'run_command': {
      const command = str(args.CommandLine) ?? '';
      return { ...base, toolName: 'Bash', content: command, inputJson: JSON.stringify({ command, description: summary }).slice(0, MAX_CONTENT) };
    }
    case 'write_to_file':
    case 'write_file':
      return { ...base, toolName: 'Write', content: path ?? name, inputJson: JSON.stringify({ file_path: path, content: str(args.Content) ?? str(args.CodeContent) }).slice(0, MAX_CONTENT) };
    case 'view_file':
    case 'read_file':
      return { ...base, toolName: 'Read', content: path ?? name, inputJson: JSON.stringify({ file_path: path }) };
    case 'list_dir':
      return { ...base, toolName: 'LS', content: path ?? str(args.DirectoryPath) ?? name, inputJson: JSON.stringify(args).slice(0, MAX_CONTENT) };
    case 'grep_search':
      return { ...base, toolName: 'Grep', content: str(args.Query) ?? str(args.Pattern) ?? name, inputJson: JSON.stringify(args).slice(0, MAX_CONTENT) };
    case 'find_by_name':
      return { ...base, toolName: 'Glob', content: str(args.Pattern) ?? name, inputJson: JSON.stringify(args).slice(0, MAX_CONTENT) };
    default: {
      const content = summary ?? path ?? (str(args.Url) ?? str(args.Query) ?? name);
      return { ...base, toolName: name, content, inputJson: JSON.stringify(args).slice(0, MAX_CONTENT) };
    }
  }
}

function capText(t: string): { content: string; contentTruncated?: true } {
  return t.length > MAX_CONTENT ? { content: t.slice(0, MAX_CONTENT), contentTruncated: true } : { content: t };
}

/** Steps → feed (oldest first), keeping the newest `maxMessages` messages. */
export function antigravityFeed(steps: readonly AgyStep[], maxMessages: number): {
  activityFeed: ActivityItem[];
  lastMessage?: string;
  model?: string;
  inputTokens?: number;
} {
  const feed: ActivityItem[] = [];
  // Tool items still waiting for their GENERIC output, oldest first.
  let pending: ActivityItem[] = [];
  let model: string | undefined;
  let inputTokens: number | undefined;
  let lastMessage: string | undefined;
  for (const step of steps) {
    const ts = step.created_at;
    if (step.type === 'USER_INPUT') {
      pending = [];
      if (step.source && !step.source.startsWith('USER')) continue;
      const text = antigravityUserText(step.content ?? '');
      if (text) feed.push({ kind: 'message', role: 'user', ...capText(text), timestamp: ts });
    } else if (step.type === 'PLANNER_RESPONSE') {
      if (step.model) model = step.model;
      if (typeof step.input_tokens === 'number') inputTokens = step.input_tokens + (step.cache_read_tokens ?? 0);
      const text = (step.content ?? '').trim();
      if (text) {
        feed.push({ kind: 'message', role: 'assistant', ...capText(text), timestamp: ts });
        lastMessage = text.slice(0, 300);
      }
      pending = [];
      for (const call of step.tool_calls ?? []) {
        if (!call?.name) continue;
        const item = toolItem(call.name, call.args ?? {}, ts);
        feed.push(item);
        pending.push(item);
      }
    } else if (step.type === 'GENERIC') {
      const target = pending.shift();
      if (!target || !step.content) continue;
      const out = toolOutput(step.content);
      if (out.text) target.resultJson = out.text.slice(0, MAX_RESULT);
      if (out.isError) target.isError = true;
      if (out.durationMs !== undefined) target.durationMs = out.durationMs;
    }
  }
  // Keep the tail: from the maxMessages-th newest message on.
  let seen = 0;
  let start = 0;
  for (let i = feed.length - 1; i >= 0; i--) {
    if (feed[i].kind === 'message' && ++seen >= maxMessages) { start = i; break; }
  }
  return { activityFeed: start > 0 ? feed.slice(start) : feed, lastMessage, model, inputTokens };
}

/** Is the agent still on its turn? agy writes a step only when it is DONE, so
 *  a turn with nothing new for minutes (a long think, a slow command) is still
 *  open. Only a text reply without tool calls ends it. */
export function antigravityTurnOpen(steps: readonly AgyStep[]): boolean {
  const last = steps[steps.length - 1];
  if (!last) return false;
  if (last.status && last.status !== 'DONE') return true;
  if (last.type === 'PLANNER_RESPONSE') return (last.tool_calls?.length ?? 0) > 0;
  return last.type === 'USER_INPUT' || last.type === 'GENERIC';
}

/** State from the steps and the file's age: an open turn counts as working for
 *  up to `openTurnMaxSec` (a crashed agent must not show working forever). */
export function antigravityState(steps: readonly AgyStep[], ageSec: number, openTurnMaxSec: number): WorkerState {
  return antigravityTurnOpen(steps) && ageSec < openTurnMaxSec ? 'working' : 'waiting';
}
