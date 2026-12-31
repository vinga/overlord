import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../types.js';
import { deliverToCodex, interruptCodexDelivery } from '../pty/codexDelivery.js';
import { flushProgressNotifications } from '../session/progressNotify.js';
import { trackCodexReceipt } from '../pty/codexReceipt.js';
import { bracketedPaste } from '../pty/injectScheduler.js';

vi.mock('../pty/codexReceipt.js', () => ({ trackCodexReceipt: vi.fn() }));
vi.mock('../session/progressStore.js', () => ({
  takeEndedPushCards: () => [{ sessionId: 'session', card: { description: 'build', rows: [], status: 'done' } }],
}));

function fixture() {
  const session = {
    sessionId: 'session', overlordId: 'ovr', proposedName: 'Test', provider: 'codex', state: 'waiting',
  } as Session;
  const ptyManager = { getPid: vi.fn(() => 123), has: () => true, write: vi.fn(() => true) };
  const ctx = { ptyManager, stateManager: { getSession: () => session }, ovrToPty: new Map([['ovr', 'pty']]) };
  const notify = vi.fn();
  const deliver = (text: string) => deliverToCodex(ctx, session, 'pty', text, notify);
  return { session, ctx, notify, deliver, ptyManager };
}

describe('Codex terminal delivery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(trackCodexReceipt).mockReturnValue(() => false);
  });
  afterEach(() => {
    interruptCodexDelivery('pty', '\r');
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('queues an idle progress ping behind chat until the chat transcript attaches', () => {
    vi.stubEnv('OVERLORD_PROGRESS_NOTIFY', '1');
    const { session, deliver, ptyManager } = fixture();
    vi.mocked(trackCodexReceipt).mockImplementationOnce(getPath => () => !!getPath());
    deliver('chat @file');
    flushProgressNotifications({
      getSession: () => session,
      inject: (_, text) => { deliver(text); return true; },
    });
    interruptCodexDelivery('pty', '\x1b[3;4R\x1b[?1;2c');
    vi.advanceTimersByTime(1100); // no screen here: Enter goes by time
    expect(ptyManager.write.mock.calls).toEqual([['pty', bracketedPaste('chat @file')], ['pty', '\r']]);
    session.transcriptPath = 'rollout.jsonl';
    vi.advanceTimersByTime(1250);
    expect(ptyManager.write.mock.calls.slice(2)).toEqual([
      ['pty', bracketedPaste('[ovr-watch] build: done')], ['pty', '\r'],
    ]);
  });

  it('stops delayed Enter when a resumed terminal reuses its id with a new PID', () => {
    const { deliver, notify, ptyManager } = fixture();
    deliver('test');
    ptyManager.getPid.mockReturnValue(456);
    vi.advanceTimersByTime(6000);
    expect(ptyManager.write).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({
      type: 'terminal:error', sessionId: 'ovr', message: expect.stringContaining('Test'),
    });
  });

  it('manual typing cancels submission and a manual Enter is sent just once', () => {
    const { deliver, ptyManager } = fixture();
    deliver('test');
    interruptCodexDelivery('pty', 'x');
    vi.advanceTimersByTime(6000);
    expect(ptyManager.write).toHaveBeenCalledTimes(1);
    deliver('\r');
    vi.advanceTimersByTime(6000);
    expect(ptyManager.write).toHaveBeenCalledTimes(2);
    expect(ptyManager.write).toHaveBeenLastCalledWith('pty', '\r');
  });
});
