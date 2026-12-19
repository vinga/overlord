import type { ActivityItem, BackgroundTask, PendingQuestionSet, WorkerState } from '../types.js';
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
 *   SYSTEM_MESSAGE    agy's own note: a background task finished, a
 *                     `schedule` run fired, a subagent's result, a restart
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

/** Steps → feed (oldest first), keeping the newest `maxMessages` messages.
 *  `notes`: SYSTEM_MESSAGE lines from antigravityBackground (computed here when not given). */
export function antigravityFeed(steps: readonly AgyStep[], maxMessages: number, notes?: ReadonlyMap<AgyStep, AgyNote>): {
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
  const sysNotes = notes ?? antigravityBackground(steps, undefined, Date.now()).notes;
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
    } else if (step.type === 'SYSTEM_MESSAGE') {
      // Not your words and not a tool's output: `pending` stays as it is.
      const note = sysNotes.get(step);
      if (note) feed.push(noteItem(note, ts));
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
  // A SYSTEM_MESSAGE (a task finished, a schedule fired) wakes the agent up.
  return last.type === 'USER_INPUT' || last.type === 'GENERIC' || last.type === 'SYSTEM_MESSAGE';
}

/** State from the steps and the file's age: an open turn counts as working for
 *  up to `openTurnMaxSec` (a crashed agent must not show working forever). */
export function antigravityState(steps: readonly AgyStep[], ageSec: number, openTurnMaxSec: number): WorkerState {
  return antigravityTurnOpen(steps) && ageSec < openTurnMaxSec ? 'working' : 'waiting';
}

// ── Background work: tasks, `schedule`, SYSTEM_MESSAGE ───────────────────────
//
// A `run_command` that outlives its WaitMsBeforeAsync, and every `schedule`,
// becomes an agy task. Its GENERIC output names it:
//   "Tool is running as a background task with task id: <conv>/task-44"
// agy then reports on it with SYSTEM_MESSAGE steps:
//   [Message] timestamp=… sender=<conv>/task-44 priority=… content=Task id "<conv>/task-44" finished with result: Duration: 9s Command exited with code 0. …
//   [Message] … sender=<conv>/task-1262 … content=Task id "<conv>/task-1262" was canceled with result: …
//   [Message] … sender=<conv>/task-298 … content=Background command is still running after 120s: <cmd>
//   [Message] … sender=<conv>/task-123 … content=<the schedule's Prompt>        (one per run)
//   [Message] … sender=system … content=[Notice] All your subagents and background tasks have been stopped due to server restart. …
//   [Message] … sender=<subagent uuid> … content=<the subagent's result>
// `manage_task {Action: "kill", TaskId}` stops a task or a schedule.

/** One SYSTEM_MESSAGE as a feed line, drawn by the client's task-notification chip. */
export interface AgyNote { summary: string; status: 'completed' | 'error' | 'running' }

export interface AgySchedule {
  taskId: string;
  prompt: string;
  setAt: number;          // epoch ms of the schedule call
  fireAt?: number;        // epoch ms of the next run, when an interval is known
  done: number;           // runs seen so far
  max?: number;           // MaxIterations
}

export interface AgyBackground {
  schedule?: AgySchedule;
  /** Background commands still running, oldest first. */
  tasks: BackgroundTask[];
  /** Tasks that ended: id → 'completed' | 'failed' | 'killed' | 'stopped' (progressStore's notification statuses). */
  statuses: Record<string, string>;
  notes: Map<AgyStep, AgyNote>;
}

const SPAWNED_RE = /running as a background task with task id: (\S+\/task-\d+)/;
const FINISHED_RE = /^Task id "([^"]+)" finished with result:/;
const CANCELED_RE = /^Task id "([^"]+)" was cancell?ed\b/;
const STILL_RUNNING_RE = /^Background command is still running after (\S+?):/;
const RESTART_RE = /stopped due to server restart/i;
/** Same cap as transcriptReader's BACKGROUND_TASK_TTL_MS: a missed message must not pin a card forever. */
const TASK_TTL_MS = 6 * 60 * 60 * 1000;

/** The sender and the body of a SYSTEM_MESSAGE step, without agy's wrapper. */
export function parseAgySystemMessage(raw: string): { sender: string; content: string } | null {
  const m = raw.match(/\[Message\]\s+(?:timestamp=\S+\s+)?sender=(\S+)\s+(?:priority=\S+\s+)?content=([\s\S]*?)\s*(?:<\/SYSTEM_MESSAGE>\s*)?$/);
  return m ? { sender: m[1], content: m[2].trim() } : null;
}

/** "*\/5 * * * *" → 5 min, "0 *\/2 * * *" → 2 h. Anything not a plain interval → undefined. */
export function cronIntervalMs(expr: string): number | undefined {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5 || f[2] !== '*' || f[3] !== '*' || f[4] !== '*') return undefined;
  const every = (x: string): number | undefined => (x === '*' ? 1 : /^\*\/\d+$/.test(x) ? Number(x.slice(2)) || undefined : undefined);
  const [min, hour] = f;
  if (hour === '*' && !/^\d+$/.test(min)) { const n = every(min); return n ? n * 60_000 : undefined; }
  if (/^\d+$/.test(min)) { const n = every(hour); return n ? n * 3_600_000 : undefined; }
  return undefined;
}

const shortTask = (id: string): string => id.slice(id.lastIndexOf('/') + 1);
const firstLine = (s: string, max: number): string => {
  const line = s.split('\n').find(l => l.trim())?.trim() ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
const ms = (iso: string | undefined): number => { const t = Date.parse(iso ?? ''); return Number.isFinite(t) ? t : NaN; };

/**
 * One pass over the steps: background commands still running, the active
 * `schedule` (with its next run), and a feed line for every SYSTEM_MESSAGE.
 * `tasksDir` is `<conversation>/.system_generated/tasks`, where agy writes
 * each task's output (`task-44.log`).
 */
export function antigravityBackground(steps: readonly AgyStep[], tasksDir: string | undefined, now: number): AgyBackground {
  const tasks = new Map<string, BackgroundTask>();
  const statuses: Record<string, string> = {};
  const notes = new Map<AgyStep, AgyNote>();
  let sched: (AgySchedule & { cron?: string; fires: number[] }) | undefined;
  // Calls still waiting for their GENERIC output, oldest first (as in antigravityFeed).
  let pending: Array<{ name: string; args: Record<string, unknown>; at: string | undefined }> = [];

  const end = (id: string, status: string): void => {
    tasks.delete(id);
    statuses[id] = status;
    if (sched?.taskId === id) sched = undefined;
  };

  for (const step of steps) {
    if (step.type === 'USER_INPUT') {
      pending = [];
    } else if (step.type === 'PLANNER_RESPONSE') {
      pending = [];
      for (const call of step.tool_calls ?? []) {
        if (!call?.name) continue;
        const args = call.args ?? {};
        pending.push({ name: call.name, args, at: step.created_at });
        if (call.name === 'manage_task' && /^kill$/i.test(str(args.Action) ?? '')) {
          const id = str(args.TaskId);
          if (id) end(id, 'killed');
        }
      }
    } else if (step.type === 'GENERIC') {
      const call = pending.shift();
      const id = step.content?.match(SPAWNED_RE)?.[1];
      if (!call || !id) continue;
      if (call.name === 'schedule') {
        const max = Number(call.args.MaxIterations);
        sched = {
          taskId: id,
          prompt: str(call.args.Prompt) ?? '',
          cron: str(call.args.CronExpression),
          setAt: ms(call.at),
          done: 0,
          max: Number.isFinite(max) && max > 0 ? max : undefined,
          fires: [],
        };
      } else {
        const command = str(call.args.CommandLine);
        tasks.set(id, {
          toolUseId: id,
          taskId: shortTask(id),
          description: str(call.args.toolSummary),
          command: command?.slice(0, 500),
          startedAt: call.at,
          outputFile: tasksDir ? `${tasksDir}/${shortTask(id)}.log` : undefined,
        });
      }
    } else if (step.type === 'SYSTEM_MESSAGE') {
      const msg = parseAgySystemMessage(step.content ?? '');
      if (!msg) continue;
      const { sender, content } = msg;
      if (sender === 'system') {
        if (RESTART_RE.test(content)) {
          for (const id of [...tasks.keys()]) end(id, 'stopped');
          sched = undefined;
          notes.set(step, { summary: 'agy restarted — background tasks stopped', status: 'error' });
        } else {
          notes.set(step, { summary: firstLine(content.replace(/^\[Notice\]\s*/, ''), 160), status: 'running' });
        }
        continue;
      }
      if (!/\/task-\d+$/.test(sender)) {
        notes.set(step, { summary: `Subagent result · ${firstLine(content, 140)}`, status: 'completed' });
        continue;
      }
      const finished = content.match(FINISHED_RE);
      if (finished) {
        const id = finished[1];
        const duration = content.match(/Duration: (\S+)/)?.[1];
        const exit = content.match(/exited with code (-?\d+)/)?.[1];
        const failed = exit !== undefined && exit !== '0';
        end(id, failed ? 'failed' : 'completed');
        const parts = [`${shortTask(id)} finished`, duration, exit !== undefined ? `exit ${exit}` : undefined].filter(Boolean);
        notes.set(step, { summary: parts.join(' · '), status: failed ? 'error' : 'completed' });
        continue;
      }
      const canceled = content.match(CANCELED_RE);
      if (canceled) {
        end(canceled[1], 'killed');
        notes.set(step, { summary: `${shortTask(canceled[1])} cancelled`, status: 'error' });
        continue;
      }
      const still = content.match(STILL_RUNNING_RE);
      if (still) {
        notes.set(step, { summary: `${shortTask(sender)} still running (${still[1]})`, status: 'running' });
        continue;
      }
      if (sched?.taskId === sender) {
        sched.done++;
        const at = ms(step.created_at);
        if (Number.isFinite(at)) sched.fires.push(at);
        notes.set(step, { summary: `⏱ Schedule check-in ${sched.done}${sched.max ? `/${sched.max}` : ''}`, status: 'running' });
        continue;
      }
      // A task whose start is outside the tail: a schedule run, most likely.
      notes.set(step, { summary: `⏱ ${shortTask(sender)} · ${firstLine(content, 120)}`, status: 'running' });
    }
  }

  for (const [id, task] of tasks) {
    const started = ms(task.startedAt);
    if (Number.isFinite(started) && now - started > TASK_TTL_MS) tasks.delete(id);
  }

  let schedule: AgySchedule | undefined;
  if (sched && !(sched.max && sched.done >= sched.max)) {
    const { fires } = sched;
    const gap = fires.length >= 2 ? fires[fires.length - 1] - fires[fires.length - 2] : undefined;
    const interval = (sched.cron ? cronIntervalMs(sched.cron) : undefined) ?? gap;
    const last = fires.length > 0 ? fires[fires.length - 1] : sched.setAt;
    // No run for two intervals: agy is gone (or the schedule ended unseen).
    const dead = interval !== undefined && Number.isFinite(last) && now - last > 2 * interval + 60_000;
    if (!dead) {
      schedule = {
        taskId: sched.taskId,
        prompt: sched.prompt,
        setAt: sched.setAt,
        fireAt: interval !== undefined && Number.isFinite(last) ? last + interval : undefined,
        done: sched.done,
        max: sched.max,
      };
    }
  }
  return { schedule, tasks: [...tasks.values()], statuses, notes };
}

/** A note as the user-role `<task-notification>` message the feed draws as a one-line chip. */
function noteItem(note: AgyNote, timestamp: string | undefined): ActivityItem {
  const summary = note.summary.replace(/<\/?(summary|status|task-notification)>/g, '');
  return { kind: 'message', role: 'user', content: `<task-notification><summary>${summary}</summary><status>${note.status}</status></task-notification>`, timestamp };
}
