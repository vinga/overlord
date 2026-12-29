import { beforeEach, describe, expect, it, vi } from 'vitest';

const kill = vi.hoisted(() => vi.fn());
vi.mock('../pty/processTree.js', () => ({ killProcessTree: kill }));
vi.mock('../pty/shellHistoryLog.js', () => ({ deleteLog: vi.fn() }));
vi.mock('../pty/pipeInjector.js', () => ({ bridgeManager: { disconnect: vi.fn() } }));
vi.mock('../session/transcriptReader.js', () => ({ findTranscriptPathAnywhere: () => undefined }));
vi.mock('../session/questionStars.js', () => ({ deleteStars: vi.fn() }));
vi.mock('../session/noteStore.js', () => ({ noteStore: { remove: vi.fn() }, isNoteId: () => false }));
vi.mock('../session/sessionStore.js', () => ({ sessionStore: { getBySessionId: () => undefined, removeActiveBySessionIds: () => [] } }));
vi.mock('../session/deletionAudit.js', () => ({ appendDeletionAudit: vi.fn() }));
vi.mock('../logger.js', () => ({ log: vi.fn() }));

import { deleteSession, type SessionDeleterDeps } from '../session/sessionDeleter.js';

const run = async (state: string, pid?: number) => {
  const deps = {
    stateManager: {
      getSession: () => ({ sessionId: 'stale-pid-test', overlordId: 'ovr-stale-pid-test', pid: 4242, state }),
      isBridge: () => false, markDeleted: vi.fn(), remove: vi.fn(), purgeOvrId: () => ['stale-pid-test'], setBridgeActive: vi.fn(),
    },
    ptyManager: { kill: vi.fn() },
    ovrToPty: new Map(), ptyToOvr: new Map(), bridgePermText: new Map(), bridgePermMode: new Map(),
    linkedBridgeSessions: new Set(), bridgeIdOverrides: new Map(),
  } as unknown as SessionDeleterDeps;
  deleteSession(deps, 'stale-pid-test', pid, 'test');
  await new Promise(r => setImmediate(r));
};

describe('deleteSession and the recorded pid', () => {
  beforeEach(() => kill.mockClear());

  it('does not signal the pid of a closed session', async () => {
    await run('closed', 4242);
    await run('closed');
    expect(kill).not.toHaveBeenCalled();
  });

  it('still stops a live session', async () => {
    await run('waiting');
    expect(kill).toHaveBeenCalledWith(4242);
  });
});
