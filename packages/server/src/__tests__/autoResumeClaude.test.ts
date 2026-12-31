import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../session/sessionStore.js', () => ({
  sessionStore: { resolveOverlordId: (sid: string) => `ovr-${sid}`, getBySessionId: () => undefined },
}));
vi.mock('../session/transcriptReader.js', () => ({
  resolveResumableSessionId: (sid: string) => ({ sessionId: sid, transcriptPath: `/${sid}.jsonl` }),
}));

import { attachToLivePty, autoResumePtySessions, openClosedSession, setResumeProgressForTest } from '../session/autoResumeBootstrap.js';
import type { AutoResumeDeps } from '../session/autoResumeBootstrap.js';

function makeDeps() {
  const live = new Set<string>();
  const spawn = vi.fn((id: string) => { live.add(id); });
  const revive = vi.fn();
  const active = vi.fn((): { sessionId: string } | undefined => undefined);
  const deps = {
    stateManager: {
      getPtySessionsToResume: () => [{ sessionId: 'sid', cwd: '/repo' }],
      reviveClosedSession: revive,
      getActiveClaudeByOvr: active,
      trackPendingResumeByMarker: vi.fn(),
      reserveOvrIdForMarker: vi.fn(),
      reserveOvrIdForPid: vi.fn(),
    },
    ptyManager: { spawn, has: (id: string) => live.has(id), getPid: () => 4242, once: vi.fn() },
    ovrToPty: new Map<string, string>(),
    ptyToOvr: new Map<string, string>(),
    linkageTracker: { trackResume: vi.fn() },
    liveAtShutdown: [{ ovrId: 'ovr-sid', sessionId: 'sid' }],
    broadcastRaw: vi.fn(),
  } as unknown as AutoResumeDeps;
  return { deps, spawn, revive, active, live };
}

describe('auto-resume of a Claude session', () => {
  beforeEach(() => setResumeProgressForTest(null));

  it('links and revives it at spawn, before claude reports in', async () => {
    const { deps, spawn, revive } = makeDeps();
    await autoResumePtySessions(deps);
    const ptyId = spawn.mock.calls[0][0];
    expect(deps.ovrToPty.get('ovr-sid')).toBe(ptyId);
    expect(deps.ptyToOvr.get(ptyId)).toBe('ovr-sid');
    expect(revive).toHaveBeenCalledWith('sid');
    expect(deps.broadcastRaw).toHaveBeenCalledWith({ type: 'terminal:linked', ovrId: 'ovr-sid', ptySessionId: ptyId, claudeSessionId: 'sid', replay: true });
  });

  it('a resume right after it attaches to the same PTY', async () => {
    const { deps, spawn } = makeDeps();
    await autoResumePtySessions(deps);
    expect(attachToLivePty('sid', deps)).toEqual({ ovrId: 'ovr-sid', ptyId: spawn.mock.calls[0][0], pid: 4242, claudeSessionId: 'sid' });
  });

  it('does not spawn when the session was resumed by hand while it was starting', async () => {
    const { deps, spawn, live } = makeDeps();
    const run = autoResumePtySessions(deps);
    live.add('pty-hand');
    deps.ovrToPty.set('ovr-sid', 'pty-hand');
    await run;
    expect(spawn).not.toHaveBeenCalled();
  });

  it('leaves it closed when the PTY host started nothing', async () => {
    const { deps, spawn, revive } = makeDeps();
    spawn.mockImplementation(() => {});
    expect(await openClosedSession({ sessionId: 'sid', cwd: '/repo' }, deps)).toBeNull();
    expect(revive).not.toHaveBeenCalled();
    expect(deps.ovrToPty.size).toBe(0);
  });
});

describe('attachToLivePty', () => {
  it('is null without a PTY, and when the linked PTY has ended', () => {
    const { deps } = makeDeps();
    expect(attachToLivePty('sid', deps)).toBeNull();
    deps.ovrToPty.set('ovr-sid', 'pty-dead');
    expect(attachToLivePty('sid', deps)).toBeNull();
  });

  it('attaches to the newer session after a /clear, without reviving the old one', () => {
    const { deps, live, active, revive } = makeDeps();
    live.add('pty-1');
    deps.ovrToPty.set('ovr-sid', 'pty-1');
    active.mockReturnValue({ sessionId: 'sid-new' });
    expect(attachToLivePty('sid', deps)?.claudeSessionId).toBe('sid-new');
    expect(revive).not.toHaveBeenCalledWith('sid');
  });

  it('revives the session when it still reads closed (the ovr index keeps closed ones)', () => {
    const { deps, live, active, revive } = makeDeps();
    live.add('pty-1');
    deps.ovrToPty.set('ovr-sid', 'pty-1');
    active.mockReturnValue({ sessionId: 'sid' });
    attachToLivePty('sid', deps);
    expect(revive).toHaveBeenCalledWith('sid');
  });
});
