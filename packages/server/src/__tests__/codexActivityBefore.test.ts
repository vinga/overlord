import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// The live codex feed is a byte-limited tail, so "load older" must parse the
// rollout's earlier turns. It used to run them through the Claude parser and
// came back empty — a long codex conversation looked cut off.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-codex-before-'));
const rollout = path.join(home, 'rollout.jsonl');

const msg = (ts: string, role: 'user' | 'assistant', text: string) => JSON.stringify({
  timestamp: ts, type: 'response_item',
  payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
});

let readActivityBefore: typeof import('../session/transcriptReader.js').readActivityBefore;

beforeAll(async () => {
  vi.stubEnv('HOME', home);
  fs.writeFileSync(rollout, [
    JSON.stringify({ timestamp: '2026-11-17T10:00:00.000Z', type: 'session_meta', payload: { id: 'x', cwd: '/r' } }),
    msg('2026-11-17T10:01:00.000Z', 'user', 'first question'),
    msg('2026-11-17T10:02:00.000Z', 'assistant', 'first answer'),
    msg('2026-11-17T15:00:00.000Z', 'user', 'late question'),
  ].join('\n') + '\n');
  ({ readActivityBefore } = await import('../session/transcriptReader.js'));
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('readActivityBefore on a codex rollout', () => {
  it('returns the earlier turns, oldest first', () => {
    const { items, hasMore } = readActivityBefore(rollout, '2026-11-17T15:00:00.000Z', 100);
    expect(items.map(i => i.content)).toEqual(['first question', 'first answer']);
    expect(hasMore).toBe(false);
  });
});
