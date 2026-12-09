import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSessionHandoff } from '../session/sessionHandoff.js';
import type { Session } from '../types.js';

let directory: string;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-handoff-test-')); });
afterEach(() => { fs.rmSync(directory, { recursive: true, force: true }); });

const source = { sessionId: 'source-1', overlordId: 'ovr-source', proposedName: 'Task',
  cwd: '/workspace with spaces', intent: 'Finish the change', pins: [{ url: 'https://example.com' }] } as Session;

describe('session handoff', () => {
  it.each(['claude', 'codex'] as const)('preserves %s messages and a full transcript independent of the source', provider => {
    const transcript = path.join(directory, 'source.jsonl');
    const rows = provider === 'claude' ? [
      { type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { content: 'Zrób zmianę' } },
      { type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { content: [{ type: 'text', text: 'Working on it' }] } },
    ] : [
      { type: 'session_meta', payload: { id: 'codex-original', cwd: source.cwd } },
      { type: 'response_item', timestamp: '2026-01-01T00:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Zrób zmianę' }] } },
      { type: 'response_item', timestamp: '2026-01-01T00:00:01Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Working on it' }] } },
    ];
    const original = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
    fs.writeFileSync(transcript, original);
    const handoff = createSessionHandoff({ ...source, provider }, transcript, 'Keep existing changes', path.join(directory, 'handoffs'));
    const context = JSON.parse(fs.readFileSync(handoff.contextPath, 'utf8'));
    expect(context.sourceSessionId).toBe('ovr-source');
    expect(context.notes).toBe('Keep existing changes');
    expect(context.recentActivity).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: 'Zrób zmianę' }),
      expect.objectContaining({ role: 'assistant', content: 'Working on it' }),
    ]));
    fs.writeFileSync(transcript, 'cleared');
    expect(fs.readFileSync(context.fullTranscriptPath, 'utf8')).toBe(original);
    expect(handoff.prompt).toContain(JSON.stringify(handoff.contextPath));
    if (process.platform !== 'win32') {
      expect(fs.statSync(handoff.contextPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(context.fullTranscriptPath).mode & 0o777).toBe(0o600);
    }
  });

  it('cleans up a failed handoff', () => {
    const root = path.join(directory, 'handoffs');
    expect(() => createSessionHandoff(source, path.join(directory, 'missing'), undefined, root)).toThrow();
    expect(fs.readdirSync(root)).toEqual([]);
  });
});
