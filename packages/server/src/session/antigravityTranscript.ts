import type { ActivityItem, PendingQuestionSet, WorkerState } from '../types.js';
import { stripAnswerMarker } from './answerMarker.js';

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
  thinking?: string;
  tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
}

interface AgyQuestion { question?: string; options?: unknown[]; is_multi_select?: boolean }

function agyQuestions(args: Record<string, unknown>): AgyQuestion[] {
  return Array.isArray(args.questions) ? (args.questions as AgyQuestion[]).filter(q => q && typeof q.question === 'string') : [];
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
    case 'write_file': {
      const content = str(args.Content) ?? str(args.CodeContent) ?? '';
      // Empty old side: the feed shows a new file as an all-added diff.
      return { ...base, toolName: 'Write', content: path ?? name, inputJson: JSON.stringify({ file_path: path, content }).slice(0, MAX_CONTENT), ...diffSides('', content) };
    }
    case 'view_file':
    case 'read_file':
      return { ...base, toolName: 'Read', content: path ?? name, inputJson: JSON.stringify({ file_path: path }) };
    case 'list_dir':
      return { ...base, toolName: 'LS', content: path ?? str(args.DirectoryPath) ?? name, inputJson: JSON.stringify(args).slice(0, MAX_CONTENT) };
    case 'grep_search':
      return { ...base, toolName: 'Grep', content: str(args.Query) ?? str(args.Pattern) ?? name, inputJson: JSON.stringify(args).slice(0, MAX_CONTENT) };
    case 'find_by_name':
      return { ...base, toolName: 'Glob', content: str(args.Pattern) ?? name, inputJson: JSON.stringify(args).slice(0, MAX_CONTENT) };
    case 'ask_question': {
      const qs = agyQuestions(args);
      return { ...base, toolName: 'Question', content: qs.map(q => q.question).join(' · ') || name, inputJson: JSON.stringify(args).slice(0, MAX_CONTENT) };
    }
    case 'update_steps': {
      // The plan checklist: show the step being worked on.
      const steps = Array.isArray(args.steps) ? args.steps as Array<{ title?: string; status?: string }> : [];
      const now = steps.find(x => x?.status === 'in_progress') ?? steps.find(x => x?.status === 'pending');
      const done = steps.filter(x => x?.status === 'completed' || x?.status === 'done').length;
      return { ...base, toolName: 'Steps', content: `${done}/${steps.length}${now?.title ? ` · ${now.title}` : ''}`, inputJson: JSON.stringify(args).slice(0, MAX_CONTENT) };
    }
    case 'exit_plan_mode':
    case 'enter_plan_mode': {
      const text = str(args.plan) ?? str(args.reason) ?? '';
      const first = text.split('\n').find(l => l.trim())?.trim() ?? '';
      return { ...base, toolName: name === 'exit_plan_mode' ? 'Plan ready' : 'Plan mode', content: first.slice(0, 200) || name, inputJson: JSON.stringify(args).slice(0, MAX_CONTENT) };
    }
    case 'invoke_subagent':
      return { ...base, toolName: 'Agent', content: str(args.Role) ?? str(args.TypeName) ?? summary ?? name, inputJson: JSON.stringify(args).slice(0, MAX_CONTENT) };
    case 'search_web':
      return { ...base, toolName: 'WebSearch', content: str(args.query) ?? str(args.Query) ?? name, inputJson: JSON.stringify(args).slice(0, MAX_CONTENT) };
    case 'read_url_content':
      return { ...base, toolName: 'WebFetch', content: str(args.Url) ?? str(args.url) ?? name, inputJson: JSON.stringify(args).slice(0, MAX_CONTENT) };
    default: {
      const content = summary ?? path ?? (str(args.Url) ?? str(args.Query) ?? name);
      return { ...base, toolName: name, content, inputJson: JSON.stringify(args).slice(0, MAX_CONTENT) };
    }
  }
}

/** Edit/Write diff sides, capped like the Claude feed's. */
function diffSides(oldText: string, newText: string): Pick<ActivityItem, 'oldString' | 'newString' | 'oldStringTruncated' | 'newStringTruncated'> {
  return {
    oldString: oldText.slice(0, MAX_CONTENT),
    newString: newText.slice(0, MAX_CONTENT),
    ...(oldText.length > MAX_CONTENT ? { oldStringTruncated: true } : {}),
    ...(newText.length > MAX_CONTENT ? { newStringTruncated: true } : {}),
  };
}

/** `edit_file` (and the replace_* tools): one Edit row with a diff per
 *  replacement, like Claude's Edit. `Target` is the text replaced. */
function editItems(name: string, args: Record<string, unknown>, timestamp?: string): ActivityItem[] | null {
  if (!/^(edit_file|replace_file_content|multi_replace_file_content)$/.test(name)) return null;
  const path = str(args.Path) ?? str(args.TargetFile) ?? str(args.AbsolutePath) ?? name;
  const list = (Array.isArray(args.Edits) ? args.Edits : Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : [args]) as Record<string, unknown>[];
  const items: ActivityItem[] = [];
  for (const e of list) {
    const oldText = str(e?.Target) ?? str(e?.TargetContent);
    const newText = str(e?.Replacement) ?? str(e?.ReplacementContent);
    if (oldText === undefined || newText === undefined) continue;
    items.push({
      kind: 'tool', timestamp, toolName: 'Edit', content: path,
      inputJson: JSON.stringify({ file_path: path, old_string: oldText, new_string: newText }).slice(0, MAX_CONTENT),
      ...diffSides(oldText, newText),
    });
  }
  return items.length > 0 ? items : null;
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
      const thought = (step.thinking ?? '').trim();
      if (thought) feed.push({ kind: 'thinking', ...capText(thought), timestamp: ts });
      const text = stripAnswerMarker(step.content ?? '').trim();
      if (text) {
        feed.push({ kind: 'message', role: 'assistant', ...capText(text), timestamp: ts });
        lastMessage = text.slice(0, 300);
      }
      pending = [];
      for (const call of step.tool_calls ?? []) {
        if (!call?.name) continue;
        const edits = editItems(call.name, call.args ?? {}, ts);
        if (edits) {
          feed.push(...edits);
          pending.push(edits[edits.length - 1]);   // one output for the whole call
          continue;
        }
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

/** An ask_question call still waiting for your answer (no output after it). */
export function antigravityPendingQuestion(steps: readonly AgyStep[]): PendingQuestionSet | undefined {
  const last = steps[steps.length - 1];
  if (last?.type !== 'PLANNER_RESPONSE') return undefined;
  const call = last.tool_calls?.find(c => c?.name === 'ask_question');
  if (!call) return undefined;
  const questions = agyQuestions(call.args ?? {}).map(q => ({
    question: q.question as string,
    multiSelect: q.is_multi_select === true,
    options: [
      ...(q.options ?? []).filter((o): o is string => typeof o === 'string').map(label => ({ label })),
      { label: 'Write-in...', builtin: true, freeText: true },
    ],
  }));
  return questions.length > 0 ? { kind: 'agy', questions } : undefined;
}

/** Is the agent still on its turn? agy writes a step only when it is DONE, so
 *  a turn with nothing new for minutes (a long think, a slow command) is still
 *  open. Only a text reply without tool calls ends it. */
export function antigravityTurnOpen(steps: readonly AgyStep[]): boolean {
  const last = steps[steps.length - 1];
  if (!last) return false;
  if (last.status && last.status !== 'DONE') return true;
  // A question waits for you: the turn is paused, not running.
  if (last.type === 'PLANNER_RESPONSE') return (last.tool_calls?.length ?? 0) > 0 && !antigravityPendingQuestion(steps);
  return last.type === 'USER_INPUT' || last.type === 'GENERIC';
}

/** State from the steps and the file's age: an open turn counts as working for
 *  up to `openTurnMaxSec` (a crashed agent must not show working forever). */
export function antigravityState(steps: readonly AgyStep[], ageSec: number, openTurnMaxSec: number): WorkerState {
  return antigravityTurnOpen(steps) && ageSec < openTurnMaxSec ? 'working' : 'waiting';
}
