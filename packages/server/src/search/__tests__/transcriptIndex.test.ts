import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TranscriptIndex, classifyLine, type ConversationSource } from '../transcriptIndexWorker.js';

const line = (o: unknown) => JSON.stringify(o) + '\n';
const claudeUser = (content: unknown, extra: Record<string, unknown> = {}) =>
  line({ type: 'user', cwd: '/repo/overlord', gitBranch: 'main', message: { role: 'user', content }, ...extra });
const claudeAssistant = (content: unknown[]) =>
  line({ type: 'assistant', cwd: '/repo/overlord', message: { role: 'assistant', content } });
const codex = (payload: unknown) => line({ type: 'response_item', payload });

function classify(raw: string): Array<[ConversationSource, string]> {
  const out: Array<[ConversationSource, string]> = [];
  classifyLine(raw.trimEnd(), (s, t) => out.push([s, t]));
  return out;
}

describe('classifyLine — Claude', () => {
  it('user text is "you"; injected command / reminder text is skipped', () => {
    expect(classify(claudeUser('fix the mikrofon'))).toEqual([['you', 'fix the mikrofon']]);
    expect(classify(claudeUser('<command-name>/clear</command-name>'))).toEqual([]);
    expect(classify(claudeUser([{ type: 'text', text: '<system-reminder>x</system-reminder>' }]))).toEqual([]);
    expect(classify(claudeUser('meta', { isMeta: true }))).toEqual([]);
  });

  it('tool_result blocks on user lines are not indexed', () => {
    expect(classify(claudeUser([{ type: 'tool_result', content: 'file dump' }]))).toEqual([]);
  });

  it('assistant text is "agent", tool_use is "tool" with name and capped input', () => {
    const big = 'x'.repeat(5000);
    const got = classify(claudeAssistant([
      { type: 'thinking', thinking: 'secret' },
      { type: 'text', text: 'Done.' },
      { type: 'tool_use', name: 'Bash', input: { command: big } },
    ]));
    expect(got[0]).toEqual(['agent', 'Done.']);
    expect(got[1][0]).toBe('tool');
    expect(got[1][1].startsWith('Bash {"command":"xxx')).toBe(true);
    expect(got[1][1].length).toBeLessThan(2100);
    expect(got).toHaveLength(2);
  });

  it('bad JSON and unknown shapes are skipped', () => {
    expect(classify('{not json')).toEqual([]);
    expect(classify(line({ type: 'summary', summary: 'mikrofon' }))).toEqual([]);
  });
});

describe('classifyLine — Codex', () => {
  it('maps user / assistant messages and both tool-call kinds', () => {
    expect(classify(codex({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }))).toEqual([['you', 'hello']]);
    expect(classify(codex({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] }))).toEqual([]);
    expect(classify(codex({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }))).toEqual([['agent', 'ok']]);
    expect(classify(codex({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'rules' }] }))).toEqual([]);
    expect(classify(codex({ type: 'function_call', name: 'shell', arguments: '{"cmd":"ls"}' }))).toEqual([['tool', 'shell {"cmd":"ls"}']]);
    expect(classify(codex({ type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch' }))).toEqual([['tool', 'apply_patch *** Begin Patch']]);
    expect(classify(codex({ type: 'reasoning', summary: [] }))).toEqual([]);
  });
});

describe('classifyLine — Antigravity', () => {
  const agy = (step: Record<string, unknown>) => line({ step_index: 1, status: 'DONE', created_at: '2026-12-14T10:00:00Z', ...step });
  it('user request without the wrapper and metadata; non-user input skipped', () => {
    const wrapped = '<USER_REQUEST>\nto biznesowe takie\n</USER_REQUEST>\n<ADDITIONAL_METADATA>cwd: C:/x</ADDITIONAL_METADATA>';
    expect(classify(agy({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: wrapped }))).toEqual([['you', 'to biznesowe takie']]);
    expect(classify(agy({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'plain <ADDITIONAL_METADATA>m</ADDITIONAL_METADATA>' })))
      .toEqual([['you', 'plain ']]);
    expect(classify(agy({ type: 'USER_INPUT', source: 'SYSTEM', content: '<USER_REQUEST>x</USER_REQUEST>' }))).toEqual([]);
  });
  it('planner text is "agent", tool calls are "tool"; tool output is not indexed', () => {
    expect(classify(agy({ type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Gotowe', thinking: 'secret',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }] })))
      .toEqual([['agent', 'Gotowe'], ['tool', 'run_command {"CommandLine":"ls"}']]);
    expect(classify(agy({ type: 'GENERIC', source: 'MODEL', content: 'output' }))).toEqual([]);
  });
});

describe('TranscriptIndex', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-search-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('matches per source, case-insensitively, never on metadata fields', () => {
    const f = path.join(dir, 'a.jsonl');
    fs.writeFileSync(f, claudeUser('Ask about MIKROFON') + claudeAssistant([{ type: 'tool_use', name: 'Grep', input: { pattern: 'needle' } }]));
    const idx = new TranscriptIndex();
    expect(idx.search('mikrofon', [f])).toEqual({ [f]: ['you'] });
    expect(idx.search('needle', [f])).toEqual({ [f]: ['tool'] });
    // `cwd` is /repo/overlord on every line — must not count as a match.
    expect(idx.search('overlord', [f])).toEqual({});
  });

  it('returns the text around the latest match in each source', () => {
    const f = path.join(dir, 's.jsonl');
    fs.writeFileSync(f, claudeUser('old note about the Mikrofon') + claudeUser('Second ask: is the MIKROFON\nstill   muted after restart?'));
    const hit = new TranscriptIndex().find('mikrofon', [f])[f];
    expect(hit.sources).toEqual(['you']);
    // The newest message wins; whitespace collapses to one line.
    expect(hit.snippets.you).toContain('second ask: is the mikrofon still muted after restart?');
    expect(hit.snippets.agent).toBeUndefined();
  });

  it('reads appended bytes, including a line split across writes', () => {
    const f = path.join(dir, 'b.jsonl');
    fs.writeFileSync(f, claudeUser('first'));
    const idx = new TranscriptIndex();
    expect(idx.search('second', [f])).toEqual({});
    const next = claudeAssistant([{ type: 'text', text: 'second reply' }]);
    fs.appendFileSync(f, next.slice(0, 20));
    expect(idx.search('second', [f])).toEqual({});
    fs.appendFileSync(f, next.slice(20));
    expect(idx.search('second', [f])).toEqual({ [f]: ['agent'] });
    expect(idx.search('first', [f])).toEqual({ [f]: ['you'] });
  });

  it('re-reads a file that shrank and drops a deleted one', () => {
    const f = path.join(dir, 'c.jsonl');
    fs.writeFileSync(f, claudeUser('old words that are long enough'));
    const idx = new TranscriptIndex();
    expect(idx.search('old', [f])).toEqual({ [f]: ['you'] });
    fs.writeFileSync(f, claudeUser('new'));
    expect(idx.search('old', [f])).toEqual({});
    expect(idx.search('new', [f])).toEqual({ [f]: ['you'] });
    fs.unlinkSync(f);
    expect(idx.search('new', [f])).toEqual({});
  });
});
