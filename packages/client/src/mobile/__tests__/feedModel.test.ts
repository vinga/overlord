import { describe, it, expect } from 'vitest';
import { buildFeed, stepsLabel, isSyntheticUser } from '../feedModel';
import type { ActivityItem } from '../../types';

const user = (content: string): ActivityItem => ({ kind: 'message', role: 'user', content });
const assistant = (content: string): ActivityItem => ({ kind: 'message', role: 'assistant', content });
const tool = (toolName: string, content: string, isError = false): ActivityItem => ({ kind: 'tool', toolName, content, isError });

describe('buildFeed', () => {
  it('keeps user and assistant messages as their own blocks', () => {
    const blocks = buildFeed([user('hej'), assistant('cześć')]);
    expect(blocks.map(b => b.kind)).toEqual(['user', 'assistant']);
  });

  it('collapses a run of tool calls into one steps block', () => {
    const blocks = buildFeed([user('zrób'), tool('Bash', 'ls'), tool('Read', 'a.ts'), assistant('gotowe')]);
    expect(blocks.map(b => b.kind)).toEqual(['user', 'steps', 'assistant']);
    const steps = blocks[1];
    expect(steps.kind === 'steps' && steps.steps.map(s => s.tool)).toEqual(['Bash', 'Read']);
  });

  it('starts a new steps block after each message', () => {
    const blocks = buildFeed([tool('Bash', 'a'), assistant('x'), tool('Bash', 'b')]);
    expect(blocks.map(b => b.kind)).toEqual(['steps', 'assistant', 'steps']);
  });

  it('folds harness-authored user content into steps, not a user bubble', () => {
    const blocks = buildFeed([user('<system-reminder>noise</system-reminder>'), assistant('ok')]);
    expect(blocks.map(b => b.kind)).toEqual(['steps', 'assistant']);
  });

  it('drops redacted thinking and empty messages', () => {
    const blocks = buildFeed([
      { kind: 'thinking', content: 'secret', isRedacted: true },
      assistant('   '),
      assistant('real'),
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe('assistant');
  });

  it('flags a failed tool call', () => {
    const [steps] = buildFeed([tool('Bash', 'exit 1', true)]);
    expect(steps.kind === 'steps' && steps.steps[0].isError).toBe(true);
  });

  it('shortens long step text to one line', () => {
    const [steps] = buildFeed([tool('Bash', `line one\n${'x'.repeat(400)}`)]);
    const text = steps.kind === 'steps' ? steps.steps[0].text : '';
    expect(text).not.toContain('\n');
    expect(text.length).toBeLessThanOrEqual(160);
  });

  it('keys blocks by position in the full feed', () => {
    const [block] = buildFeed([assistant('x')], 40);
    expect(block.key).toBe('i40');
  });

  it('marks compaction as a note', () => {
    const blocks = buildFeed([{ kind: 'compact', content: '' }]);
    expect(blocks[0].kind).toBe('note');
  });
});

describe('isSyntheticUser', () => {
  it('recognises task notifications', () => {
    expect(isSyntheticUser('  <task-notification><task-id>x</task-id>')).toBe(true);
    expect(isSyntheticUser('no to robimy!')).toBe(false);
  });
});

describe('stepsLabel', () => {
  it('uses the singular for one step only', () => {
    expect(stepsLabel(1)).toBe('1 step');
    expect(stepsLabel(5)).toBe('5 steps');
  });
});
