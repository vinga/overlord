import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { matchRolloutByMarker, parseRolloutHolders } from '../session/codexRolloutWin.js';
import { findCodexRolloutForPtyMarkerWin } from '../session/codexSession.js';

const CMD = (id: string) => `C:\\npm\\codex.exe --dangerously-bypass-approvals-and-sandbox -c "shell_environment_policy.set.OVERLORD_PTY_ID=\\"${id}\\""`;

describe('matchRolloutByMarker', () => {
  const rows = [
    { file: 'A.jsonl', holders: [{ pid: 1, cmd: CMD('codex-1-aaa') }] },
    { file: 'B.jsonl', holders: [{ pid: 2, cmd: CMD('codex-1-aaab') }] },
    { file: 'C.jsonl', holders: [] },
  ];

  it('picks the file whose holder carries this PTY id, not a longer id sharing its prefix', () => {
    expect(matchRolloutByMarker(rows, 'codex-1-aaa')).toBe('A.jsonl');
    expect(matchRolloutByMarker(rows, 'codex-1-aaab')).toBe('B.jsonl');
  });

  it('also reads the unescaped form (node shim command line)', () => {
    expect(matchRolloutByMarker([{ file: 'D', holders: [{ pid: 3, cmd: 'codex.js -c shell_environment_policy.set.OVERLORD_PTY_ID="codex-9-x"' }] }], 'codex-9-x')).toBe('D');
  });

  it('refuses to guess between two files or with no match', () => {
    expect(matchRolloutByMarker(rows, 'codex-2-zzz')).toBeNull();
    const twice = [...rows, { file: 'E.jsonl', holders: [{ pid: 5, cmd: CMD('codex-1-aaa') }] }];
    expect(matchRolloutByMarker(twice, 'codex-1-aaa')).toBeNull();
  });
});

describe('parseRolloutHolders', () => {
  it('reads PowerShell JSON, including single objects it unwraps', () => {
    expect(parseRolloutHolders('[{"file":"A","holders":{"pid":7,"cmd":"x"}}]')).toEqual([{ file: 'A', holders: [{ pid: 7, cmd: 'x' }] }]);
    expect(parseRolloutHolders('{"file":"A","holders":[]}')).toEqual([{ file: 'A', holders: [] }]);
    expect(parseRolloutHolders('garbage')).toEqual([]);
  });
});

describe('findCodexRolloutForPtyMarkerWin', () => {
  let home: string;
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-codex-win-'));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  });
  afterEach(() => {
    process.env.HOME = saved.HOME;
    process.env.USERPROFILE = saved.USERPROFILE;
    fs.rmSync(home, { recursive: true, force: true });
  });

  function rollout(name: string, id: string): string {
    const dir = path.join(home, '.codex', 'sessions', '2026', '12', '23');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd: 'C:\\x' } }) + '\n');
    return file;
  }

  it('links the rollout held by the process with this PTY marker, skipping claimed files', async () => {
    const mine = rollout('rollout-2026-12-23T10-00-00-aaaa.jsonl', 'aaaa');
    const other = rollout('rollout-2026-12-23T10-00-01-bbbb.jsonl', 'bbbb');
    let asked: string[] = [];
    const found = await findCodexRolloutForPtyMarkerWin('codex-1-me', Date.now() - 1000, new Set([other.replace(/\\/g, '/')]), async (files) => {
      asked = files;
      return files.map((file) => ({ file, holders: [{ pid: 1, cmd: CMD('codex-1-me') }] }));
    });
    expect(asked).toEqual([mine]);
    expect(found).toEqual({ sessionId: 'aaaa', transcriptPath: mine });
  });

  it('does not run the probe when no rollout was written since the spawn', async () => {
    rollout('rollout-2026-12-23T10-00-00-aaaa.jsonl', 'aaaa');
    let called = false;
    const found = await findCodexRolloutForPtyMarkerWin('codex-1-me', Date.now() + 60_000, new Set(), async () => { called = true; return []; });
    expect(found).toBeNull();
    expect(called).toBe(false);
  });

  it('a resume (no fresh-since) probes an older rollout the TUI reopened', async () => {
    const old = rollout('rollout-2026-12-23T10-00-00-aaaa.jsonl', 'aaaa');
    fs.utimesSync(old, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    const found = await findCodexRolloutForPtyMarkerWin('codex-1-me', undefined, new Set(), async (files) =>
      files.map((file) => ({ file, holders: [{ pid: 1, cmd: CMD('codex-1-me') }] })));
    expect(found).toEqual({ sessionId: 'aaaa', transcriptPath: old });
  });
});
