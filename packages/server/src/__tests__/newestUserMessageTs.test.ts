import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newestUserMessageTs } from '../session/feedMerge.js';
import { readTranscriptState } from '../session/transcriptReader.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function feedOf(records: object[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-newest-user-'));
  dirs.push(dir);
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  return readTranscriptState(file).activityFeed ?? [];
}

const queued = (prompt: string, timestamp: string) => ({
  type: 'attachment', timestamp,
  attachment: { type: 'queued_command', prompt, timestamp, commandMode: 'prompt', origin: { kind: 'human' } },
});
const summary = {
  type: 'user', isCompactSummary: true, timestamp: '2026-12-31T11:37:16.705Z',
  message: { role: 'user', content: 'This session is being continued from a previous conversation' },
};

describe('newestUserMessageTs', () => {
  it('skips a compaction summary that carries an older time than the messages before it', () => {
    const feed = feedOf([queued('first', '2026-12-31T11:49:06.428Z'), queued('second', '2026-12-31T11:49:10.168Z'), summary]);
    expect(feed.at(-1)?.isCompactSummary).toBe(true);
    expect(newestUserMessageTs(feed)).toBe('2026-12-31T11:49:10.168Z');
  });

  it('takes a message sent after the summary', () => {
    expect(newestUserMessageTs(feedOf([summary, queued('later', '2026-12-31T11:56:35.161Z')]))).toBe('2026-12-31T11:56:35.161Z');
  });

  it('is undefined when only a summary is left', () => {
    expect(newestUserMessageTs(feedOf([summary]))).toBeUndefined();
  });
});
