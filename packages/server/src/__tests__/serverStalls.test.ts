import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const execSyncMock = vi.hoisted(() => vi.fn(() => ''));
const execMock = vi.hoisted(() => vi.fn());
vi.mock('child_process', async (orig) => ({
  ...(await orig<typeof import('child_process')>()),
  execSync: execSyncMock,
  exec: execMock,
}));
const queryMock = vi.hoisted(() => vi.fn());
vi.mock('../ai/claudeQuery.js', () => ({ runClaudeQuery: queryMock }));

import { StateManager, parseWindowsProcessList } from '../session/stateManager.js';
import { IntentSummarizer, intentBackoffMs } from '../ai/intentSummary.js';

const realPlatform = process.platform;

describe('Windows process lookup', () => {
  // The constructor reads the real machine state; only the lookup is under test.
  function lookup(sessions: Array<Record<string, unknown>> = [], livePty = false) {
    const sm = Object.create(StateManager.prototype);
    Object.assign(sm, {
      processSnapshot: new Map([[1, { parentPid: 0, name: 'root.exe' }]]),
      processSnapshotAge: 0,
      processInfoMisses: new Map(),
      ideNameByPid: new Map(),
      ancestryPendingPids: new Set(),
      processSnapshotScheduled: false,
      sessions: new Map(sessions.map((s, i) => [String(i), s])),
      hasLivePtyFn: () => livePty,
      readIdeInfo: () => undefined,
      onChange: vi.fn(),
    });
    return sm;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    execSyncMock.mockClear();
    execMock.mockReset();
    Object.defineProperty(process, 'platform', { value: 'win32' });
  });
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(process, 'platform', { value: realPlatform });
  });

  it('never blocks on an unknown pid', () => {
    const sm = lookup();
    expect(sm.detectIdeFromProcessChain(500)).toBeUndefined();
    expect(sm.isSpawnedByOverlord(500)).toBe(false);
    expect(execSyncMock).not.toHaveBeenCalled();
  });

  it('settles a burst of new pids with one background listing', () => {
    const session = { pid: 500, state: 'waiting', cwd: 'C:/x', sessionType: 'plain', ideName: undefined };
    const sm = lookup([session]);
    execMock.mockImplementation((_c: string, _o: object, cb: (e: null, out: string) => void) =>
      cb(null, '1|0|root.exe\r\n400|1|Code.exe\r\n500|400|claude.exe\r\n501|999|claude.exe\r\n'));
    for (const pid of [500, 501]) {
      expect(sm.isAncestryPending(pid)).toBe(true);
      sm.requestProcessSnapshot(pid);
    }
    vi.runAllTimers();
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(session.ideName).toBe('VS Code');
    expect(sm.onChange).toHaveBeenCalledTimes(1);
    // 501's parent is gone: remembered, so it does not ask again.
    expect(sm.isAncestryPending(501)).toBe(false);
  });

  it('keeps an embedded session embedded while its PTY is live', () => {
    const make = () => ({ pid: 500, overlordId: 'o', state: 'waiting', cwd: 'C:/x', sessionType: 'embedded' });
    const map = parseWindowsProcessList('1|0|root.exe\n500|1|claude.exe');
    const live = make();
    lookup([live], true).applyProcessSnapshot(map, [500]);
    expect(live.sessionType).toBe('embedded');
    const outside = make();
    lookup([outside], false).applyProcessSnapshot(map, [500]);
    expect(outside.sessionType).toBe('plain');
  });

  it('recovers after a failed listing', () => {
    const sm = lookup();
    execMock.mockImplementationOnce((_c: string, _o: object, cb: (e: Error, out: string) => void) => cb(new Error('x'), ''));
    execMock.mockImplementationOnce((_c: string, _o: object, cb: (e: null, out: string) => void) => cb(null, '500|1|claude.exe\n1|0|root.exe'));
    sm.requestProcessSnapshot(500);
    vi.runAllTimers();
    expect(execMock).toHaveBeenCalledTimes(2);
    expect(sm.ancestryPendingPids.size).toBe(0);
  });
});

describe('intent queries', () => {
  let dir: string;
  beforeEach(() => {
    vi.useFakeTimers();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-intent-'));
    queryMock.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('backs off from 1 to 30 minutes', () => {
    expect([1, 2, 3, 10].map(intentBackoffMs)).toEqual([60_000, 120_000, 240_000, 1_800_000]);
  });

  it('does not start a new query on every poll after a failure', async () => {
    const transcriptPath = path.join(dir, 't.jsonl');
    fs.writeFileSync(transcriptPath, `${JSON.stringify({ type: 'user', message: { content: 'please fix it' } })}\n`);
    const session = { sessionId: 'intent-test', state: 'waiting', transcriptPath };
    const s = new IntentSummarizer({ getSession: () => session, setIntent: vi.fn() } as never);
    queryMock.mockRejectedValue(new Error("You've hit your weekly limit"));
    const poll = async (ms: number) => {
      for (let t = 0; t < ms; t += 3000) {
        s.maybeRefreshIntent('intent-test', dir);
        await vi.advanceTimersByTimeAsync(3000);
      }
    };
    await poll(57_000);
    expect(queryMock).toHaveBeenCalledTimes(1);
    await poll(12_000);
    expect(queryMock).toHaveBeenCalledTimes(2);
  });
});
