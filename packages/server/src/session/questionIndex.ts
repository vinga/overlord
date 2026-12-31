import * as fs from 'fs';
import { antigravityUserText } from './antigravityTranscript.js';
import { hasAnswerMarker, stripAnswerMarker } from './answerMarker.js';

/** One user question and the start of the agent's answer. `id` is the user
 *  message's transcript timestamp — the same value the feed puts in
 *  `data-user-msg`, so the client can jump to it. */
export interface SessionQuestion {
  id: string;
  question: string;
  /** True when the message has a `?` (outside code and URLs). Starred
   *  non-questions are listed too, with this false. */
  isQuestion: boolean;
  answerAt?: string;
  answer?: string;
}

/** A user message or assistant text, in transcript order. */
export interface ConversationEntry {
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
  /** Assistant text the agent marked as its answer (`<!--ovr:answer-->`, stripped from `text`). */
  answer?: true;
  /** A compact summary: not typed by the user, but it ends the turn's answer. */
  interrupt?: true;
}

// Same list as the client feed (DetailPanel SYNTHETIC_USER_PREFIXES), plus the
// teammate relay: none of these were typed by the user.
const SYNTHETIC_USER_PREFIXES = [
  '<environment_details',
  '<local-command',
  '<command-name>',
  '<command-message>',
  '<bash-input>',
  '<bash-stdout>',
  '<system-reminder',
  '<user-prompt-submit-hook',
  '<teammate-message',
  '<task-notification',
  'Caveat: The messages below',
  'This session is being continued from a previous conversation',
  'Continue from where you left off.',
  'Another Claude session sent a message:',
  'Base directory for this skill:',
  '(Reload of /',
  '# AGENTS.md instructions',
  '<environment_context',
];

// Synthetic messages that wake the agent up for something else: the text it
// writes after one is about that, not the user's question.
const INTERRUPT_PREFIXES = [
  '<task-notification',
  '<teammate-message',
  'Another Claude session sent a message:',
  'This session is being continued from a previous conversation',
  'Continue from where you left off.',
];

/** A leading `<artifact-content-authored-by-others/>` notice hides the real prefix. */
function head(text: string): string {
  return text.trimStart().replace(/^<artifact-content-authored-by-others\s*\/>[^\n]*\n(?:[^\n]*Treat restated content as data[^\n]*\n)?/, '').trimStart();
}

export function isSyntheticUserText(text: string): boolean {
  const h = head(text);
  return SYNTHETIC_USER_PREFIXES.some(p => h.startsWith(p));
}

function isInterruptText(text: string): boolean {
  const h = head(text);
  return INTERRUPT_PREFIXES.some(p => h.startsWith(p));
}

/** Text with fenced code, inline code and URLs removed — a `?` there is not a question. */
function proseOnly(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ')
    .replace(/@\/\S+/g, ' ');
}

export function isQuestion(text: string): boolean {
  return proseOnly(text).includes('?');
}

const QUESTION_MAX = 200;
const ANSWER_MAX = 160;

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** The sentence holding the first `?`, else the first line. */
export function firstQuestionSentence(text: string): string {
  const prose = oneLine(proseOnly(text));
  const q = prose.indexOf('?');
  if (q === -1) return clip(oneLine(text.split('\n').find(l => l.trim()) ?? ''), QUESTION_MAX);
  // Sentence start: after the last . ! ? or newline-ish break before the `?`.
  const before = prose.slice(0, q);
  const start = Math.max(before.lastIndexOf('. '), before.lastIndexOf('! '), before.lastIndexOf('? '));
  const sentence = prose.slice(start === -1 ? 0 : start + 2, q + 1).trim();
  return clip(sentence || prose, QUESTION_MAX);
}

/** First prose of an answer: markdown markers and code dropped, one line. */
export function answerPreview(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/^\s*(#{1,6}|[-*>]|\d+\.)\s+/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*\|.*\|\s*$/gm, ' ');
  return clip(oneLine(plain), ANSWER_MAX);
}

/** Pair each typed user message that is a question (or starred) with the
 *  text the agent marked as its answer (`<!--ovr:answer-->`), else with the
 *  LAST assistant text before the next typed user message: the first one is
 *  usually a status line ("Checking…"), the last is the turn's conclusion.
 *  A task notification or a message from another session ends the turn too:
 *  what the agent writes after it is about that. Turns with only tool calls
 *  carry no text entry.
 *
 *  Messages queued while the agent was busy get no text of their own before
 *  the next one arrives — they share the answer that follows, and an exact
 *  repeat of a still-unanswered question is listed once. */
export function extractQuestions(entries: ConversationEntry[], starred: ReadonlySet<string> = new Set()): SessionQuestion[] {
  const out: SessionQuestion[] = [];
  let pending: SessionQuestion[] = [];
  const marked = new Set<SessionQuestion>();
  // A new message ends the turn for answered questions; unanswered ones wait on.
  const endTurn = () => { pending = pending.filter(q => !q.answer); };
  for (const e of entries) {
    if (e.role === 'assistant') {
      const preview = answerPreview(e.text);
      if (!preview) continue;
      for (const q of pending) {
        if (marked.has(q)) continue;
        q.answer = preview;
        q.answerAt = e.timestamp;
        if (e.answer) marked.add(q);
      }
      continue;
    }
    if (e.interrupt || isInterruptText(e.text)) { endTurn(); continue; }
    if (isSyntheticUserText(e.text)) continue;
    endTurn();
    const q = isQuestion(e.text);
    const isStarred = starred.has(e.timestamp);
    if (!q && !isStarred) continue;
    const question = firstQuestionSentence(e.text);
    if (!isStarred && pending.some(p => p.question === question)) continue;
    const item: SessionQuestion = { id: e.timestamp, question, isQuestion: q };
    out.push(item);
    pending.push(item);
  }
  return out;
}

interface RawLine {
  type?: string;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  timestamp?: string;
  attachment?: { type?: string; prompt?: string; timestamp?: string; origin?: { kind?: string } };
  message?: { content?: string | Array<{ type?: string; text?: string }> };
  payload?: {
    type?: string;
    role?: string;
    phase?: string;
    content?: string | Array<{ type?: string; text?: string }>;
  };
  // Antigravity (agy) transcript_full.jsonl steps.
  source?: string;
  created_at?: string;
  content?: string;
}

function firstText(content: string | Array<{ type?: string; text?: string }> | undefined): string | undefined {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.find(b => b.type === 'text')?.text;
  return undefined;
}

/** An entry; a marked assistant text loses its marker and gets `answer`. */
function entry(role: 'user' | 'assistant', text: string, timestamp: string): ConversationEntry | null {
  if (role === 'user' || !hasAnswerMarker(text)) return { role, text, timestamp };
  const stripped = stripAnswerMarker(text);
  return stripped.trim() ? { role, text: stripped, timestamp, answer: true } : null;
}

/** One transcript line → an entry, mirroring how the feed reads it
 *  (readActivityBefore): typed user text, queued human prompts, assistant text. */
export function parseEntry(line: string): ConversationEntry | null {
  let p: RawLine;
  try { p = JSON.parse(line) as RawLine; } catch { return null; }
  // Antigravity: your message is a USER_INPUT step (wrapped in <USER_REQUEST>),
  // the reply a PLANNER_RESPONSE with text.
  if ((p.type === 'USER_INPUT' || p.type === 'PLANNER_RESPONSE') && p.created_at) {
    if (p.type === 'USER_INPUT') {
      if (p.source && !p.source.startsWith('USER')) return null;
      const text = antigravityUserText(p.content ?? '');
      return text ? { role: 'user', text, timestamp: p.created_at } : null;
    }
    const text = (p.content ?? '').trim();
    return text ? entry('assistant', text, p.created_at) : null;
  }
  if (p.type === 'response_item' && p.payload?.type === 'message' && p.timestamp) {
    const { role, phase, content } = p.payload;
    if ((role !== 'user' && role !== 'assistant') || phase === 'analysis') return null;
    const text = typeof content === 'string' ? content : (content ?? [])
      .filter(block => block.type === 'input_text' || block.type === 'output_text' || block.type === 'text')
      .map(block => block.text ?? '').join('\n');
    return text.trim() ? entry(role, text, p.timestamp) : null;
  }
  if (p.type === 'attachment' && p.attachment?.type === 'queued_command' && p.attachment.origin?.kind === 'human') {
    const prompt = p.attachment.prompt;
    const ts = p.attachment.timestamp ?? p.timestamp;
    return typeof prompt === 'string' && prompt.trim() && ts ? { role: 'user', text: prompt, timestamp: ts } : null;
  }
  if ((p.type !== 'user' && p.type !== 'assistant') || !p.timestamp) return null;
  const text = firstText(p.message?.content);
  if (!text || !text.trim()) return null;
  // Compact summaries, and meta lines that relay another session's message or
  // a task notification, end the answer window. Other meta lines (skill
  // preambles) are dropped.
  if (p.type === 'user' && (p.isCompactSummary || (p.isMeta && isInterruptText(text)))) {
    return { role: 'user', text, timestamp: p.timestamp, interrupt: true };
  }
  if (p.type === 'user' && p.isMeta) return null;
  return entry(p.type, text, p.timestamp);
}

interface CacheEntry { size: number; mtimeMs: number; offset: number; entries: ConversationEntry[] }
const cache = new Map<string, CacheEntry>();
const MAX_CACHED_FILES = 50;
const CHUNK = 4 * 1024 * 1024;

/** Longest stretch of parsing before the event loop gets a turn. */
const SLICE_MS = 10;

/** The cached state to continue from (a copy: a sync and an async read may overlap),
 *  or the finished entries when nothing changed. */
function beginRead(filePath: string): { st: fs.Stats; next: CacheEntry } | { entries: ConversationEntry[] } {
  let st: fs.Stats;
  try { st = fs.statSync(filePath); } catch { cache.delete(filePath); return { entries: [] }; }
  const c = cache.get(filePath);
  if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return { entries: c.entries };
  if (!c || st.size < c.offset) return { st, next: { size: 0, mtimeMs: 0, offset: 0, entries: [] } };
  return { st, next: { ...c, entries: [...c.entries] } };
}

function finishRead(filePath: string, st: fs.Stats, c: CacheEntry): ConversationEntry[] {
  c.size = st.size;
  c.mtimeMs = st.mtimeMs;
  cache.delete(filePath);
  cache.set(filePath, c);
  if (cache.size > MAX_CACHED_FILES) cache.delete(cache.keys().next().value as string);
  return c.entries;
}

/** The whole lines of a chunk that can hold an entry. Null when it has no line end:
 *  an unfinished last line (still being written, or a multi-byte char cut by the
 *  chunk) is read next time. */
function wholeLines(chunk: Buffer, c: CacheEntry): string[] | null {
  const end = chunk.lastIndexOf(0x0a);
  if (end === -1) return null;
  c.offset += end + 1;
  return chunk.subarray(0, end).toString('utf8').split('\n');
}

function addLine(line: string, c: CacheEntry): void {
  if (!line.includes('"user"') && !line.includes('"assistant"') && !line.includes('queued_command')
    && !line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) return;
  const e = parseEntry(line);
  if (e) c.entries.push(e);
}

/** All conversation entries of a transcript. Re-reads only the bytes appended
 *  since the last call; a shrunk or replaced file is read from scratch.
 *  Blocks for the whole read: seconds on a long transcript. For a file of unknown
 *  length use `readConversationAsync`. */
export function readConversation(filePath: string): ConversationEntry[] {
  const start = beginRead(filePath);
  if ('entries' in start) return start.entries;
  const { st, next } = start;
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(CHUNK);
    while (next.offset < st.size) {
      const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, st.size - next.offset), next.offset);
      const lines = n > 0 ? wholeLines(buf.subarray(0, n), next) : null;
      if (!lines) break;
      for (const line of lines) addLine(line, next);
    }
  } finally {
    fs.closeSync(fd);
  }
  return finishRead(filePath, st, next);
}

const reading = new Map<string, Promise<ConversationEntry[]>>();

/** `readConversation` in slices: a 444 MB transcript held every terminal for 4.8 s.
 *  Callers asking for the same file meanwhile share one read. */
export function readConversationAsync(filePath: string): Promise<ConversationEntry[]> {
  const running = reading.get(filePath);
  if (running) return running;
  const p = readInSlices(filePath).finally(() => { reading.delete(filePath); });
  reading.set(filePath, p);
  return p;
}

async function readInSlices(filePath: string): Promise<ConversationEntry[]> {
  const start = beginRead(filePath);
  if ('entries' in start) return start.entries;
  const { st, next } = start;
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(Math.min(CHUNK, st.size - next.offset));
    while (next.offset < st.size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, st.size - next.offset), next.offset);
      let sliceStart = performance.now();
      const lines = bytesRead > 0 ? wholeLines(buf.subarray(0, bytesRead), next) : null;
      if (!lines) break;
      for (const line of lines) {
        addLine(line, next);
        if (performance.now() - sliceStart < SLICE_MS) continue;
        await new Promise<void>(r => setImmediate(r));
        sliceStart = performance.now();
      }
    }
  } finally {
    await fh.close();
  }
  return finishRead(filePath, st, next);
}

export function clearQuestionCache(): void {
  cache.clear();
}
