import { describe, it, expect } from 'vitest';
import { scanTurn, turnPhase, turnOpenSince } from '../session/turnState.js';

const line = (o: object) => JSON.stringify(o);
const assistant = (stop: string | null, blocks: string[] = ['text'], extra: object = {}) =>
  line({ type: 'assistant', timestamp: '2026-11-28T10:00:00.000Z', message: { stop_reason: stop, content: blocks.map(type => ({ type })) }, ...extra });
const toolResult = () => line({ type: 'user', timestamp: '2026-11-28T10:00:01.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } });
const userSays = (text: string, extra: object = {}) => line({ type: 'user', timestamp: '2026-11-28T10:00:02.000Z', message: { content: text }, ...extra });
const meta = (type: string, extra: object = {}) => line({ type, ...extra });
const phase = (...lines: string[]) => turnPhase(scanTurn(lines));

describe('turn phase from the transcript tail', () => {
  it('is ended after an end_turn reply', () => {
    expect(phase(userSays('hi'), assistant('end_turn'))).toBe('ended');
  });

  it('is ended once turn_duration is written, whatever came before it', () => {
    expect(phase(assistant(null), meta('system', { subtype: 'stop_hook_summary' }), meta('system', { subtype: 'turn_duration' }))).toBe('ended');
  });

  it('is open while a tool call is out', () => {
    expect(phase(userSays('do it'), assistant('tool_use', ['tool_use']))).toBe('open');
  });

  it('is open after a tool result: the model owes the next step', () => {
    expect(phase(assistant('tool_use', ['tool_use']), toolResult())).toBe('open');
  });

  it('is open on thinking and on text that precedes a tool call', () => {
    expect(phase(assistant('tool_use', ['thinking']))).toBe('open');
    expect(phase(assistant('tool_use', ['text']))).toBe('open');
  });

  it('is open right after the user sends a message', () => {
    expect(phase(assistant('end_turn'), meta('system', { subtype: 'turn_duration' }), userSays('next task'))).toBe('open');
  });

  it('steps over the bookkeeping entries Claude writes between events', () => {
    expect(phase(
      assistant('tool_use', ['tool_use']), toolResult(),
      meta('attachment'), meta('api-request'), meta('mode'), meta('custom-title'), meta('file-history-snapshot'),
    )).toBe('open');
  });

  it('ignores subagent entries and harness-authored user entries', () => {
    expect(phase(
      assistant('end_turn'),
      assistant('tool_use', ['tool_use'], { isSidechain: true }),
      userSays('<system-reminder>x</system-reminder>', { isMeta: true }),
    )).toBe('ended');
  });

  it('is ended when the user interrupts', () => {
    expect(phase(assistant('tool_use', ['tool_use']), userSays('[Request interrupted by user for tool use]'))).toBe('ended');
  });

  it('treats other terminal stop reasons as the end', () => {
    expect(phase(assistant('max_tokens'))).toBe('ended');
    expect(phase(assistant('stop_sequence'))).toBe('ended');
  });

  it('does not claim to know for entries without stop_reason', () => {
    expect(phase(assistant(null))).toBe('unknown');
  });

  it('does not read a local command as "the model owes a reply"', () => {
    expect(phase(userSays('<command-name>/model</command-name>'))).toBe('unknown');
    expect(phase(userSays('<local-command-stdout>ok</local-command-stdout>'))).toBe('unknown');
    expect(phase(userSays('<bash-input>ls</bash-input>'))).toBe('unknown');
  });

  it('does not know for a compaction summary or an empty tail', () => {
    expect(phase(userSays('This session is being continued', { isCompactSummary: true }))).toBe('unknown');
    expect(phase()).toBe('unknown');
    expect(phase(meta('mode'), 'not json')).toBe('unknown');
  });

  it('reports when the open stretch began', () => {
    expect(turnOpenSince(scanTurn([toolResult()]))).toBe(Date.parse('2026-11-28T10:00:01.000Z'));
    expect(turnOpenSince(scanTurn([]))).toBeUndefined();
  });
});

// ── End to end through readTranscriptState, on a real file ──────────────────
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach } from 'vitest';
import { readTranscriptState, _resetCachesForTest } from '../session/transcriptReader.js';

describe('session state follows the turn, not the clock', () => {
  let dir: string;
  let file: string;
  const at = (secAgo: number) => new Date(Date.now() - secAgo * 1000);
  const write = (lines: string[], secAgo: number) => {
    fs.writeFileSync(file, lines.join('\n') + '\n');
    fs.utimesSync(file, at(secAgo), at(secAgo));
    _resetCachesForTest();
  };
  const bash = line({ type: 'assistant', timestamp: at(300).toISOString(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overlord-turn-'));
    file = path.join(dir, 'sess.jsonl');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('keeps working through a tool that has been running for five minutes', () => {
    write([userSays('run the tests'), bash], 300);
    expect(readTranscriptState(file).state).toBe('working');
  });

  it('keeps working while the model thinks for a minute after a tool result', () => {
    write([userSays('run the tests'), bash, toolResult()], 60);
    expect(readTranscriptState(file).state).toBe('working');
  });

  it('keeps working when bookkeeping entries are the last thing written', () => {
    write([userSays('go'), bash, toolResult(), meta('api-request'), meta('attachment'), meta('mode')], 30);
    expect(readTranscriptState(file).state).toBe('working');
  });

  it('is waiting the moment the turn ends, with no settling delay', () => {
    write([userSays('hi'), assistant('end_turn'), meta('system', { subtype: 'turn_duration' })], 0);
    expect(readTranscriptState(file).state).toBe('waiting');
  });

  it('gives up on an open turn after ten minutes of silence', () => {
    write([userSays('go'), bash, toolResult()], 601);
    expect(readTranscriptState(file).state).toBe('waiting');
  });

  it('is waiting after an interruption', () => {
    write([userSays('go'), bash, userSays('[Request interrupted by user for tool use]')], 2);
    expect(readTranscriptState(file).state).toBe('waiting');
  });

  it('reports when the open stretch began, for the resumed-process check', () => {
    write([userSays('go'), bash, toolResult()], 5);
    const r = readTranscriptState(file) as { turnOpenSince?: number };
    expect(r.turnOpenSince).toBe(Date.parse('2026-11-28T10:00:01.000Z'));
  });
});
