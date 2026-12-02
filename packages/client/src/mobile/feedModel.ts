import type { ActivityItem } from '../types';
import { speechWasMuted } from '../lib/sessionSpeechMute';

export interface FeedStep {
  tool: string;
  text: string;
  isError: boolean;
}

/** Long text the harness sends in your name: a skill's instructions, or the
 *  summary that opens a continued session. */
export function isHarnessText(text: string): boolean {
  return text.startsWith('Base directory for this skill')
    || text.trimStart().startsWith('This session is being continued from a previous conversation');
}

export type FeedBlock =
  /** `harness`: a skill's instructions or a compaction summary, sent as your
   *  message by the harness, not typed by you; shown folded to 3 lines. */
  | { kind: 'user'; key: string; text: string; pending?: boolean; timestamp?: string; harness?: boolean }
  | { kind: 'assistant'; key: string; text: string; timestamp?: string; speech?: 'heard' | 'muted' }
  | { kind: 'steps'; key: string; steps: FeedStep[] }
  | { kind: 'note'; key: string; text: string };

// What the harness puts in the user role without the user typing it.
const SYNTHETIC_USER_PREFIXES = [
  '<environment_details',
  '<local-command',
  '<command-name>',
  '<bash-input>',
  '<bash-stdout>',
  '<system-reminder',
  '<user-prompt-submit-hook',
  '<task-notification',
  'Caveat: The messages below',
  'This session is being continued from a previous conversation',
  'Continue from where you left off.',
];

export function isSyntheticUser(content: string): boolean {
  const head = content.trimStart();
  return SYNTHETIC_USER_PREFIXES.some(p => head.startsWith(p));
}

const STEP_TEXT_MAX = 160;

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > STEP_TEXT_MAX ? `${flat.slice(0, STEP_TEXT_MAX - 1)}…` : flat;
}

/** Identity of a feed item that survives the feed growing at either end —
 *  not its index, which shifts whenever an older item is loaded in front. */
function identity(item: ActivityItem): string {
  return `${item.timestamp ?? ''}|${item.kind}|${item.role ?? ''}|${item.toolName ?? ''}`;
}

/**
 * The activity feed as a phone reads it: what the user said, what the agent
 * answered or narrated, and — collapsed into one row per stretch — the tool
 * calls, hidden thinking and harness chatter in between.
 */
export function buildFeed(items: ActivityItem[]): FeedBlock[] {
  const blocks: FeedBlock[] = [];
  let steps: FeedStep[] | null = null;
  let stepsKey = '';

  const flush = () => {
    if (steps && steps.length > 0) blocks.push({ kind: 'steps', key: stepsKey, steps });
    steps = null;
  };
  const addStep = (key: string, step: FeedStep) => {
    if (!steps) { steps = []; stepsKey = key; }
    steps.push(step);
  };

  const seen = new Map<string, number>();
  items.forEach((item) => {
    // Parallel tool calls share a timestamp; number the repeats.
    const id = identity(item);
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    const key = n === 0 ? id : `${id}#${n}`;
    if (item.kind === 'message' && item.role === 'user') {
      if (!item.content.trim()) return;
      if (isSyntheticUser(item.content)) {
        addStep(key, { tool: 'System', text: oneLine(item.content.replace(/<[^>]+>/g, ' ')), isError: false });
        return;
      }
      flush();
      blocks.push({ kind: 'user', key, text: item.content, pending: item.pending, timestamp: item.timestamp, ...(isHarnessText(item.content) ? { harness: true } : {}) });
      return;
    }
    if ((item.kind === 'message' && item.role === 'assistant') || item.kind === 'speech' || item.kind === 'summary') {
      if (!item.content.trim()) return;
      flush();
      // Speech: what the agent said with `say` — the phone cannot hear the laptop.
      const speech = item.kind === 'speech' ? (speechWasMuted(item) ? 'muted' as const : 'heard' as const) : undefined;
      blocks.push({ kind: 'assistant', key, text: item.content, timestamp: item.timestamp, ...(speech ? { speech } : {}) });
      return;
    }
    if (item.kind === 'compact') {
      flush();
      blocks.push({ kind: 'note', key, text: 'Context was compacted' });
      return;
    }
    if (item.kind === 'recap') {
      flush();
      blocks.push({ kind: 'note', key, text: oneLine(item.content) });
      return;
    }
    if (item.kind === 'thinking') {
      // Redacted or empty thinking carries nothing readable.
      if (item.isRedacted || !item.content.trim()) return;
      // Narration between tool calls is said to the user: show it as text.
      if (item.visible) {
        flush();
        blocks.push({ kind: 'assistant', key, text: item.content, timestamp: item.timestamp });
        return;
      }
      addStep(key, { tool: 'Thinking', text: oneLine(item.content), isError: false });
      return;
    }
    addStep(key, { tool: item.toolName ?? 'Tool', text: oneLine(item.content), isError: item.isError === true });
  });
  flush();
  return blocks;
}

export function stepsLabel(count: number): string {
  return count === 1 ? '1 step' : `${count} steps`;
}
