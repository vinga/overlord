import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readTranscriptState, _resetCachesForTest, _tailReadStatsForTest } from '../session/transcriptReader.js';

// A Codex rollout holds tool outputs of hundreds of KB, so the last 2 MB hold too
// few lines and every update used to re-read up to 32 MB. Growth must cost only the
// new bytes, and must give the same result as a fresh read.
const NOW = new Date('2026-12-31T12:00:00Z').getTime();
const PIN = new Date(NOW - 60_000);
const rec = (type: string, payload: object) => JSON.stringify({ timestamp: PIN.toISOString(), type, payload });

function turn(i: number, outputBytes = 50): string {
  return [
    rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: `pytanie ${i} – zażółć` }, { type: 'input_image', image_url: 'x'.repeat(outputBytes) }] }),
    rec('response_item', { type: 'reasoning', encrypted_content: 'z'.repeat(outputBytes) }),
    rec('response_item', { type: 'function_call', name: 'shell', call_id: `f${i}`, arguments: JSON.stringify({ command: 'git push origin main' }) }),
    rec('response_item', { type: 'function_call_output', call_id: `f${i}`, output: `To https://github.com/acme/app.git\n   1a2b3c4..5d6e7f8  main -> feat-${i % 3}\n` }),
    rec('response_item', { type: 'custom_tool_call', name: 'exec', call_id: `c${i}`, input: `await tools.exec_command({cmd:"ls ${i}"})` }),
    rec('response_item', { type: 'custom_tool_call_output', call_id: `c${i}`, output: [{ type: 'input_text', text: `out ${i}` }, { type: 'input_image', image_url: 'y'.repeat(outputBytes) }] }),
    rec('event_msg', { type: 'item_completed', item: { big: 'q'.repeat(50) } }),
    rec('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 5 + i, cached_input_tokens: 4 }, model_context_window: 258_400 } }),
    rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `odpowiedź ${i}` }] }),
  ].join('\n') + '\n';
}
const turns = (from: number, to: number, bytes?: number) => Array.from({ length: to - from }, (_, k) => turn(from + k, bytes)).join('');

describe('incremental Codex read', () => {
  let dir: string;
  let fp: string;
  const append = (s: string) => { fs.appendFileSync(fp, s); fs.utimesSync(fp, PIN, PIN); vi.advanceTimersByTime(2000); };
  const read = () => readTranscriptState(fp);
  const freshRead = () => { _resetCachesForTest(); return readTranscriptState(fp); };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-codexinc-'));
    fp = path.join(dir, '.codex', 'sessions', 'rollout-x.jsonl');
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    _resetCachesForTest();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    fs.writeFileSync(fp, rec('session_meta', { id: 'x', model: 'gpt' }) + '\n');
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('equals a fresh read after each append, tool results included', () => {
    append(turns(0, 5));
    read();
    for (let i = 5; i < 20; i += 5) {
      append(turns(i, i + 5));
      const before = _tailReadStatsForTest.incremental;
      const grown = read();
      expect(_tailReadStatsForTest.incremental).toBe(before + 1);
      expect(grown.activityFeed!.length).toBeGreaterThan(0);
      expect(grown.branches).toEqual(expect.arrayContaining(['acme/app:feat-1']));
      expect(grown.inputTokens).toBe(5 + i + 4); // the last turn's; cached tokens are part of it
      expect(grown.contextWindow).toBe(258_400);
      expect(grown).toEqual(freshRead());
    }
  });

  it('pairs a call with an output that arrives later', () => {
    append(rec('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'late', input: 'await tools.exec_command({cmd:"ls"})' }) + '\n');
    expect(read().activityFeed!.at(-1)!.resultJson).toBeUndefined();
    append(rec('response_item', { type: 'custom_tool_call_output', call_id: 'late', output: [{ type: 'input_text', text: 'late result' }] }) + '\n');
    expect(read().activityFeed!.at(-1)!.resultJson).toContain('late result');
  });

  it('reads only the new bytes when giant lines fill the tail window', () => {
    append(turns(0, 20, 300_000)); // ~18 MB in 180 lines
    read();
    append(turn(20));
    const alloc = vi.spyOn(Buffer, 'alloc');
    const grown = read();
    const largest = Math.max(...alloc.mock.calls.map(c => c[0]));
    alloc.mockRestore();
    expect(largest).toBeLessThan(10_000);
    expect(grown).toEqual(freshRead());
  });

  it('leaves a half-written line for the next read, also inside a UTF-8 character', () => {
    append(turns(0, 3));
    read();
    const bytes = Buffer.from(turn(3), 'utf-8');
    const cut = bytes.indexOf(Buffer.from('ż')) + 1;
    fs.appendFileSync(fp, bytes.subarray(0, cut));
    vi.advanceTimersByTime(2000);
    expect(read().lastMessage).toBe('odpowiedź 2');
    fs.appendFileSync(fp, bytes.subarray(cut));
    fs.utimesSync(fp, PIN, PIN);
    vi.advanceTimersByTime(2000);
    const grown = read();
    expect(grown.lastMessage).toBe('odpowiedź 3');
    expect(grown).toEqual(freshRead());
  });

  it('re-reads a file that shrank', () => {
    append(turns(0, 10));
    read();
    fs.writeFileSync(fp, turns(50, 52));
    fs.utimesSync(fp, PIN, PIN);
    vi.advanceTimersByTime(2000);
    const shrunk = read();
    expect(shrunk.lastMessage).toBe('odpowiedź 51');
    expect(shrunk).toEqual(freshRead());
  });
});
