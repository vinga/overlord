import type { ActivityItem } from '../types';

export interface FeedStep {
  tool: string;
  text: string;
  isError: boolean;
}

export type FeedBlock =
  | { kind: 'user'; key: string; text: string; pending?: boolean; timestamp?: string }
  | { kind: 'assistant'; key: string; text: string; timestamp?: string }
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

/**
 * The activity feed as a phone reads it: what the user said, what the agent
 * answered, and — collapsed into one row per stretch — the tool calls, thinking
 * and harness chatter in between. `offset` is the index of `items[0]` in the
 * full feed, so keys stay stable when older items are revealed.
 */
export function buildFeed(items: ActivityItem[], offset = 0): FeedBlock[] {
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

  items.forEach((item, i) => {
    const key = `i${offset + i}`;
    if (item.kind === 'message' && item.role === 'user') {
      if (!item.content.trim()) return;
      if (isSyntheticUser(item.content)) {
        addStep(key, { tool: 'System', text: oneLine(item.content.replace(/<[^>]+>/g, ' ')), isError: false });
        return;
      }
      flush();
      blocks.push({ kind: 'user', key, text: item.content, pending: item.pending, timestamp: item.timestamp });
      return;
    }
    if ((item.kind === 'message' && item.role === 'assistant') || item.kind === 'speech') {
      if (!item.content.trim()) return;
      flush();
      blocks.push({ kind: 'assistant', key, text: item.content, timestamp: item.timestamp });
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
