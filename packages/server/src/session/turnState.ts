/**
 * Where a Claude transcript stands in its turn — read from what the transcript
 * says, not guessed from how long the file has been quiet.
 *
 * Claude Code records the boundaries explicitly: an assistant entry carries
 * `stop_reason: "tool_use"` while the turn continues and `"end_turn"` (or
 * another terminal reason) when it is over, and a `system` entry with subtype
 * `turn_duration` follows the end. Between those, silence means the model is
 * thinking or a tool is running — not that the agent is done. Timing the
 * silence (8 s after a tool result, 5 s after text) is what made the state
 * flip WORKING → WAITING → WORKING in the middle of a turn.
 */

export interface ConversationEvent {
  type: 'assistant' | 'user';
  timestamp?: string;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  message?: { stop_reason?: string | null; content?: unknown };
  [key: string]: unknown;
}

export interface TurnScan {
  /** Last assistant/user entry of the main conversation; null when the tail has none. */
  last: ConversationEvent | null;
  /** A `turn_duration` entry was written after `last`. */
  endMarked: boolean;
}

/** Cheap pre-filter: the tail is mostly bookkeeping entries (api-request,
 *  attachment, mode, …) that can be megabytes; only these are worth parsing. */
function mayMatter(line: string): boolean {
  return line.includes('"type":"assistant"') || line.includes('"type":"user"') || line.includes('"turn_duration"');
}

/**
 * Walk the tail backwards to the last entry that is part of the conversation.
 * Bookkeeping entries, subagent (sidechain) entries and harness-authored user
 * entries (`isMeta`) are stepped over: they say nothing about whose move it is.
 */
export function scanTurn(tailLines: readonly string[]): TurnScan {
  let endMarked = false;
  for (let i = tailLines.length - 1; i >= 0; i--) {
    const line = tailLines[i];
    if (!line || !mayMatter(line)) continue;
    let parsed: { type?: string; subtype?: string; isSidechain?: boolean; isMeta?: boolean };
    try { parsed = JSON.parse(line); } catch { continue; }
    if (!parsed || parsed.isSidechain === true) continue;
    if (parsed.type === 'system') {
      if (parsed.subtype === 'turn_duration') endMarked = true;
      continue;
    }
    if (parsed.type !== 'assistant' && parsed.type !== 'user') continue;
    if (parsed.type === 'user' && parsed.isMeta === true) continue;
    return { last: parsed as ConversationEvent, endMarked };
  }
  return { last: null, endMarked };
}

export type TurnPhase =
  /** The turn is over; the agent waits for the user. */
  | 'ended'
  /** The turn continues: the model owes a reply, or a tool is running. */
  | 'open'
  /** The transcript does not say (older entries without `stop_reason`, local
   *  commands): the caller falls back to timing. */
  | 'unknown';

/** User text the harness writes for a local command or shell escape. No model
 *  turn follows these, so they must not read as "the model owes a reply". */
const LOCAL_USER_PREFIXES = ['<command-name>', '<local-command', '<bash-input>', '<bash-stdout>', '<bash-stderr>'];

function userText(event: ConversationEvent): string | null {
  const content = event.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const first = content[0] as { type?: string; text?: string } | undefined;
  return first?.type === 'text' && typeof first.text === 'string' ? first.text : null;
}

export function isToolResult(event: ConversationEvent): boolean {
  const content = event.message?.content;
  return Array.isArray(content) && (content[0] as { type?: string } | undefined)?.type === 'tool_result';
}

export function isInterruption(event: ConversationEvent): boolean {
  return (userText(event) ?? '').startsWith('[Request interrupted by user');
}

export function turnPhase(scan: TurnScan): TurnPhase {
  const { last, endMarked } = scan;
  if (!last) return 'unknown';
  if (endMarked) return 'ended';

  if (last.type === 'assistant') {
    const stop = last.message?.stop_reason;
    if (stop === 'tool_use') return 'open';
    // end_turn, max_tokens, stop_sequence, refusal — the model stopped.
    if (typeof stop === 'string' && stop !== '') return 'ended';
    return 'unknown';
  }

  if (isInterruption(last)) return 'ended';
  if (isToolResult(last)) return 'open';
  if (last.isCompactSummary === true) return 'unknown';
  const text = userText(last);
  if (text === null) return 'unknown';
  const head = text.trimStart();
  if (LOCAL_USER_PREFIXES.some(p => head.startsWith(p))) return 'unknown';
  return 'open';
}

/**
 * An open turn with no transcript write for this long is treated as dead. One
 * tool call may legitimately run that long (Bash allows 10 minutes); a process
 * that is gone is caught separately by its PID.
 */
export const OPEN_TURN_MAX_SEC = 600;

/** Epoch ms of the entry that opened the current stretch, for the staleness
 *  check against the process start (a resumed process does not continue a turn
 *  its predecessor was killed in). */
export function turnOpenSince(scan: TurnScan): number | undefined {
  const ts = scan.last?.timestamp;
  if (!ts) return undefined;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : undefined;
}
