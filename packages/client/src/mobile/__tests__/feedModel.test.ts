import { describe, it, expect } from 'vitest';
import { buildFeed, stepsLabel, isSyntheticUser } from '../feedModel';
import type { ActivityItem } from '../../types';

const user = (content: string): ActivityItem => ({ kind: 'message', role: 'user', content });
const assistant = (content: string): ActivityItem => ({ kind: 'message', role: 'assistant', content });
const tool = (toolName: string, content: string, isError = false): ActivityItem => ({ kind: 'tool', toolName, content, isError });

describe('buildFeed', () => {
  it('shows every `say` as an assistant bubble tagged heard or muted', () => {
    const blocks = buildFeed([
      { kind: 'speech', content: 'Deploy done', speechMuted: false },
      { kind: 'speech', content: 'Pods down', speechMuted: true },
      { kind: 'speech', content: 'old item' },
    ]);
    expect(blocks.map(b => b.kind === 'assistant' && b.speech)).toEqual(['heard', 'muted', 'muted']);
  });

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

  it('keeps a block key when older items are loaded in front', () => {
    const late: ActivityItem = { ...assistant('x'), timestamp: '2026-11-28T10:00:05Z' };
    const early: ActivityItem = { ...assistant('y'), timestamp: '2026-11-28T10:00:01Z' };
    const [alone] = buildFeed([late]);
    const withOlder = buildFeed([early, late]);
    expect(withOlder[1].key).toBe(alone.key);
    expect(withOlder[0].key).not.toBe(alone.key);
  });

  it('gives parallel tool calls with one timestamp distinct keys', () => {
    const t = '2026-11-28T10:00:00Z';
    const blocks = buildFeed([{ ...assistant('a'), timestamp: t }, { ...assistant('b'), timestamp: t }]);
    expect(new Set(blocks.map(b => b.key)).size).toBe(2);
  });

  it('shows visible narration as text, not as a step', () => {
    const blocks = buildFeed([{ kind: 'thinking', content: 'Checking the build.', visible: true }, tool('Bash', 'npm test')]);
    expect(blocks.map(b => b.kind)).toEqual(['assistant', 'steps']);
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
