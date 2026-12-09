import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findCodexRolloutForPid } from '../session/codexSession.js';

let directory: string;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-pid-rollout-')); });
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
function rollout(id: string) {
  const file = path.join(directory, `rollout-${id}.jsonl`);
  // Real metadata is larger than 16 KB; the first line must be read in full.
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/same-project', base_instructions: 'x'.repeat(24000) } }) + '\n');
  return file;
}

describe('Codex transcript ownership', () => {
  it('keeps concurrent workers in the same cwd on their own transcripts regardless of mtime', async () => {
    const umber = rollout('umber');
    const snorri = rollout('snorri');
    const paths = vi.fn(async (pid: number) => pid === 101 ? [umber] : [snorri]);
    expect(await findCodexRolloutForPid(101, paths)).toEqual({ sessionId: 'umber', transcriptPath: umber });
    expect(await findCodexRolloutForPid(102, paths)).toEqual({ sessionId: 'snorri', transcriptPath: snorri });
  });
  it('waits when a process is briefly reading both a parent and current rollout', async () => {
    expect(await findCodexRolloutForPid(101, async () => [rollout('parent'), rollout('current')])).toBeNull();
  });
  it('ignores duplicate descriptors for the same file', async () => {
    const file = rollout('one');
    expect(await findCodexRolloutForPid(101, async () => [file, file])).toEqual({ sessionId: 'one', transcriptPath: file });
  });
  it('does not look up invalid pids or guess a file for a process without a rollout', async () => {
    const paths = vi.fn(async () => [] as string[]);
    expect(await findCodexRolloutForPid(0, paths)).toBeNull();
    expect(paths).not.toHaveBeenCalled();
    expect(await findCodexRolloutForPid(101, paths)).toBeNull();
  });
});
