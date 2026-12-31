import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelCodexSubmit, codexPaste, scheduleCodexSubmit } from '../pty/codexSubmit.js';

const receipts = new Set<string>();
vi.mock('../pty/codexReceipt.js', () => ({
  trackCodexReceipt: (_: unknown, text: string) => () => receipts.has(text),
}));

const FOOTER = '\n\n  GPT-6.3 Astra low · C:\\projekty\\x\n  ? for shortcuts';
const composer = (text: string) => `• earlier reply\n\n› ${text.split('\n').join('\n  ')}${FOOTER}`;
const EMPTY = composer('Ask Codex to do anything');
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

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
    vi.spyOn(console, 'log').mockImplementation(() => {});
    receipts.clear();
    screen = EMPTY;
    alive = true;
  });
  afterEach(() => {
    cancelCodexSubmit('test');
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends line breaks as Alt+Enter on Windows only', () => {
    expect(codexPaste('a\nb\r\n\r\nc', 'win32')).toBe(paste('a\x1b\rb\x1b\r\x1b\rc'));
    expect(codexPaste('a\nb', 'darwin')).toBe(paste('a\nb'));
  });

  it('holds Enter while a slow Codex is still reading the paste', () => {
    send('hello world');
    vi.advanceTimersByTime(4000); // nothing read yet
    screen = composer('hel');
    vi.advanceTimersByTime(2000);
    screen = composer('hello wor');
    vi.advanceTimersByTime(2000);
    expect(enters()).toBe(0);
    screen = composer('hello world');
    vi.advanceTimersByTime(600);
    expect(enters()).toBe(1);
  });

  it('presses Enter again when it became a new line', () => {
    send();
    screen = composer('hello');
    vi.advanceTimersByTime(600);
    screen = composer('hello\n');
    vi.advanceTimersByTime(1650);
    expect(enters()).toBe(2);
    screen = EMPTY;
    vi.runAllTimers();
    expect(enters()).toBe(2);
    expect(onWarning).not.toHaveBeenCalled();
  });

  it('sends the next message when a busy Codex took the first, without a transcript entry', () => {
    send('first');
    send('second');
    screen = composer('first');
    vi.advanceTimersByTime(600);
    expect(write).toHaveBeenCalledTimes(2);
    screen = `• Queued follow-up inputs\n  ↳ first\n\n› Ask Codex to do anything${FOOTER}`;
    vi.advanceTimersByTime(450);
    expect(write).toHaveBeenLastCalledWith(paste('second'));
    screen = composer('second');
    vi.advanceTimersByTime(600);
    screen = EMPTY;
    vi.runAllTimers();
    expect(enters()).toBe(2);
    expect(onWarning).not.toHaveBeenCalled();
  });

  it('recognizes wrapped text and text with blank lines', () => {
    send('one two three\n\n• four');
    screen = composer('one two\nthree\n\n• four');
    vi.advanceTimersByTime(600);
    expect(enters()).toBe(1);
  });

  it('submits a paste placeholder once it stops changing', () => {
    send('x'.repeat(3000));
    screen = composer('[Pasted Content 3000 chars]');
    vi.advanceTimersByTime(2000);
    expect(enters()).toBe(0);
    vi.advanceTimersByTime(1500);
    expect(enters()).toBe(1);
    screen = EMPTY;
    vi.runAllTimers();
    expect(onWarning).not.toHaveBeenCalled();
  });

  it('goes by time without a screen, and by the transcript for the end', () => {
    screen = null;
    send();
    vi.advanceTimersByTime(1050);
    expect(enters()).toBe(1);
    receipts.add('hello');
    vi.runAllTimers();
    expect(enters()).toBe(1);
    expect(onWarning).not.toHaveBeenCalled();
  });

  it('gives up after the limit and withholds the second message', () => {
    send();
    send('second');
    screen = composer('hello');
    vi.advanceTimersByTime(59_000);
    expect(onWarning).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1500);
    expect(enters()).toBe(6);
    expect(onWarning).toHaveBeenCalledTimes(2);
    expect(onWarning).toHaveBeenLastCalledWith(expect.stringContaining('Queued message not sent'));
  });

  it('does not submit a draft someone added to', () => {
    send();
    screen = composer('hello');
    vi.advanceTimersByTime(600);
    screen = composer('hello edited');
    vi.advanceTimersByTime(300);
    screen = composer('hello');
    vi.advanceTimersByTime(10_000);
    expect(enters()).toBe(1);
  });

  it('cancels before Enter on manual input or terminal replacement', () => {
    send();
    cancelCodexSubmit('test');
    send();
    alive = false;
    screen = composer('hello');
    vi.runAllTimers();
    expect(enters()).toBe(0);
  });
});
