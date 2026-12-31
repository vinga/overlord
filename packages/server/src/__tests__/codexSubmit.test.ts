import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelCodexSubmit, scheduleCodexSubmit } from '../pty/codexSubmit.js';

const receipts = new Set<string>();
vi.mock('../pty/codexReceipt.js', () => ({
  trackCodexReceipt: (_: unknown, text: string) => () => receipts.has(text),
}));

describe('Codex PTY delivery', () => {
  const write = vi.fn((_data: string) => true);
  const onWarning = vi.fn();
  let screen: string | null;
  let alive: boolean;
  const send = (text = 'hello') => scheduleCodexSubmit({
    ptyId: 'test', text, write, isAlive: () => alive, readScreen: () => screen,
    getPath: () => undefined, onWarning,
  });
  const enters = () => write.mock.calls.filter(([s]) => s === '\r').length;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    receipts.clear();
    screen = null;
    alive = true;
  });
  afterEach(() => {
    cancelCodexSubmit('test');
    vi.useRealTimers();
  });

  it('keeps checking after a missing frame and stops on receipt despite stale text', () => {
    send();
    vi.advanceTimersByTime(950);
    expect(enters()).toBe(1);
    screen = '› hello';
    vi.advanceTimersByTime(800);
    expect(enters()).toBe(2);
    receipts.add('hello');
    vi.runAllTimers();
    expect(enters()).toBe(2);
    expect(onWarning).not.toHaveBeenCalled();
  });

  it('serializes chat and completion, including @ and multiline text', () => {
    send();
    const ping = '[ovr-watch] @build\ncompleted';
    send(ping);
    vi.advanceTimersByTime(200);
    expect(write.mock.calls).toEqual([['\x1b[200~hello\x1b[201~'], ['\r']]);
    receipts.add('hello');
    vi.advanceTimersByTime(1000);
    expect(write.mock.calls.slice(2)).toEqual([['\x1b[200~' + ping + '\x1b[201~'], ['\r']]);
    receipts.add(ping);
    vi.runAllTimers();
    expect(onWarning).not.toHaveBeenCalled();
  });

  it('retries only twice and withholds a second message on timeout', () => {
    send();
    send('second');
    screen = '› hello';
    vi.advanceTimersByTime(5149);
    expect(onWarning).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(enters()).toBe(3);
    expect(write).toHaveBeenCalledTimes(4);
    expect(onWarning).toHaveBeenCalledTimes(2);
    expect(onWarning).toHaveBeenLastCalledWith(expect.stringContaining('Queued message not sent'));
  });

  it.each(['› hello edited', '› [Pasted text #1 +4 lines]', '› hello\n\n• reply'])(
    'does not retry after a changed or ambiguous frame %s', frame => {
      send();
      screen = '› hello';
      vi.advanceTimersByTime(200);
      screen = frame;
      vi.advanceTimersByTime(1000);
      screen = '› hello';
      vi.runAllTimers();
      expect(enters()).toBe(1);
    });

  it('cancels before Enter on manual input or terminal replacement', () => {
    send();
    cancelCodexSubmit('test');
    send();
    alive = false;
    vi.runAllTimers();
    expect(enters()).toBe(0);
  });
});
