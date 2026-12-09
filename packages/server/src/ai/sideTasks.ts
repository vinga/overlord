import * as fs from 'fs';
import { runClaudeQuery, NO_TOOLS_ARGS } from './claudeQuery.js';

/**
 * "Generate a title" / "Summarize this conversation" run aside: a throwaway
 * `claude -p` in the hidden query worker reads a text excerpt of the
 * transcript, so the session's own agent is never prompted and its turn and
 * context stay untouched.
 */
export type SideTaskKind = 'title' | 'summary';

const TAIL_BYTES = 2 * 1024 * 1024;
const HEAD_BYTES = 256 * 1024;
export const EXCERPT_MAX_CHARS = 40_000;
const TURN_MAX_CHARS = 4_000;
const TIMEOUT_MS = 90_000;

interface Turn { role: 'user' | 'assistant'; text: string }

function readSlice(path: string, fromEnd: boolean, bytes: number): { text: string; partial: boolean } {
  const size = fs.statSync(path).size;
  const len = Math.min(size, bytes);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(path, 'r');
  try { fs.readSync(fd, buf, 0, len, fromEnd ? size - len : 0); } finally { fs.closeSync(fd); }
  return { text: buf.toString('utf-8'), partial: size > len };
}

const NOISE_PREFIXES = ['<environment_details', '<environment_context', '<local-command', '<command-name>', '<system-reminder', '<task-notification'];

function cleanUserText(raw: string): string {
  const t = raw.trim();
  if (!t || NOISE_PREFIXES.some(p => t.startsWith(p))) return '';
  return t;
}

/** One transcript line → a user/assistant text turn, or null. Tool calls, tool
 *  results, thinking and harness-injected (`isMeta`) messages are skipped. */
export function turnFromLine(line: string): Turn | null {
  let d: {
    type?: string; isMeta?: boolean;
    message?: { role?: string; content?: unknown };
    payload?: { type?: string; role?: string; content?: Array<{ type?: string; text?: string }> };
  };
  try { d = JSON.parse(line); } catch { return null; }
  if (d.type === 'user' || d.type === 'assistant') {
    if (d.isMeta) return null;
    const c = d.message?.content;
    let text = '';
    if (typeof c === 'string') text = c;
    else if (Array.isArray(c)) {
      text = c.filter((b: { type?: string; text?: unknown }) => b?.type === 'text' && typeof b.text === 'string')
        .map((b: { text: string }) => b.text).join('\n');
    }
    text = d.type === 'user' ? cleanUserText(text) : text.trim();
    return text ? { role: d.type, text } : null;
  }
  // Codex rollout
  if (d.type === 'response_item' && d.payload?.type === 'message' && (d.payload.role === 'user' || d.payload.role === 'assistant')) {
    const raw = (d.payload.content ?? []).map(b => b.text ?? '').join('\n');
    const text = d.payload.role === 'user' ? cleanUserText(raw) : raw.trim();
    return text ? { role: d.payload.role, text } : null;
  }
  return null;
}

function parseTurns(text: string, dropFirst: boolean, dropLast: boolean): Turn[] {
  const lines = text.split('\n');
  if (dropFirst) lines.shift();
  if (dropLast) lines.pop();
  const out: Turn[] = [];
  for (const l of lines) {
    if (!l.trim()) continue;
    const t = turnFromLine(l);
    if (t) out.push(t);
  }
  return out;
}

const fmt = (t: Turn) => `${t.role === 'user' ? 'USER' : 'ASSISTANT'}: ${t.text.length > TURN_MAX_CHARS ? `${t.text.slice(0, TURN_MAX_CHARS)} …` : t.text}`;

/** The conversation as plain text: the first user message (the original goal)
 *  plus the newest turns that fit in `maxChars`. */
export function buildConversationExcerpt(transcriptPath: string, maxChars = EXCERPT_MAX_CHARS): string {
  const tail = readSlice(transcriptPath, true, TAIL_BYTES);
  const turns = parseTurns(tail.text, tail.partial, false);
  const kept: string[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const s = fmt(turns[i]);
    if (used + s.length > maxChars && kept.length > 0) break;
    kept.unshift(s);
    used += s.length;
  }
  const keptAll = kept.length === turns.length;
  if (keptAll && !tail.partial) return kept.join('\n\n');
  const head = readSlice(transcriptPath, false, HEAD_BYTES);
  const first = parseTurns(head.text, false, head.partial).find(t => t.role === 'user');
  const lead = first ? `${fmt(first)}\n\n[… earlier conversation omitted …]\n\n` : '[… earlier conversation omitted …]\n\n';
  return lead + kept.join('\n\n');
}

export interface SideTaskContext {
  jiraKeys?: string[];
  branch?: string;
  currentName?: string;
}

export function buildPrompt(kind: SideTaskKind, excerpt: string, ctx: SideTaskContext): string {
  const facts = [
    ctx.jiraKeys?.length ? `Tickets in this session: ${ctx.jiraKeys.join(', ')}` : '',
    ctx.branch ? `Git branch: ${ctx.branch}` : '',
    ctx.currentName ? `Current session name: ${ctx.currentName}` : '',
  ].filter(Boolean).join('\n');
  const head = kind === 'title' ? [
    'Write a concise title for the developer conversation below.',
    '',
    'Rules:',
    '- 3-7 words. Noun phrase or gerund. Present tense. No period.',
    '- Capture the core task, not the first message.',
    '- If there is an associated JIRA ticket, prefix it: `PROJ-123 Ticket title — concise title`, or `PROJ-123 concise title` if only the key is known.',
    '- Output ONLY the title on a single line. No quotes, no preamble, no explanation.',
  ] : [
    'Summarize the conversation below for its owner, who switches between many sessions and is coming back to this one cold.',
    'They need to understand in ~20 seconds what is going on and whether anything is waiting on them.',
    '',
    '**Format (markdown):**',
    '',
    '### Where we are',
    '1–2 sentences: what this session is about and its state right now (done, in progress, blocked, waiting).',
    '',
    '### What happened',
    '- 2–5 bullets: outcomes and decisions in plain words — what now works, what was found, what was agreed.',
    '',
    '### Waiting on you',
    'The question or action the owner must take now, concretely. If none, write "Nothing."',
    '',
    '### Next',
    'One sentence: what happens next.',
    '',
    '**Rules:**',
    '- Plain language, as you would brief a colleague. Describe effects, not implementation.',
    '- No file paths, function names, endpoints, field names or test counts — unless the owner must act on one.',
    '- Do not narrate the agent\'s steps ("ran tests", "read the file"). Skip a section that has nothing.',
    '- ≤ 120 words. Write in the language the owner mostly writes in.',
    '- Output only the card.',
  ];
  return [...head, '', facts, '', '<conversation>', excerpt, '</conversation>'].join('\n');
}

/** First non-empty line, stripped of quotes / markdown / a trailing period. */
export function cleanTitle(raw: string): string {
  const line = raw.split('\n').map(l => l.trim()).find(Boolean) ?? '';
  return line.replace(/^#+\s*/, '').replace(/^["'`*]+|["'`*]+$/g, '').replace(/\.$/, '').trim().slice(0, 160);
}

const modelFor = (kind: SideTaskKind) => process.env.OVERLORD_SIDE_MODEL || (kind === 'title' ? 'haiku' : 'sonnet');

export async function runSideTask(kind: SideTaskKind, transcriptPath: string, ctx: SideTaskContext): Promise<string> {
  const excerpt = buildConversationExcerpt(transcriptPath);
  if (!excerpt.trim()) throw new Error('conversation is empty');
  const out = await runClaudeQuery(buildPrompt(kind, excerpt, ctx), TIMEOUT_MS, undefined, {
    model: modelFor(kind),
    extraArgs: [...NO_TOOLS_ARGS],
    priority: true,
  });
  const result = kind === 'title' ? cleanTitle(out) : out.trim();
  if (!result) throw new Error('empty reply');
  return result;
}
