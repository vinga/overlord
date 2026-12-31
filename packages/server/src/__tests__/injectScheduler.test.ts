import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  shouldUseExtraEnter,
  scheduleInject,
  computeFirstEnterDelay,
  inputBoxText,
  needsResubmit,
  bracketForPty,
  bracketedPaste,
} from '../pty/injectScheduler.js';

// ── bracketForPty ─────────────────────────────────────────────────────────────

describe('bracketForPty', () => {
  it('leaves short single-line text as typed keystrokes', () => {
    expect(bracketForPty('tak', false)).toBe('tak');
    expect(bracketForPty('/clear', false)).toBe('/clear');
  });

  it('brackets multi-line text as one paste', () => {
    expect(bracketForPty('a\nb', false)).toBe('\x1b[200~a\nb\x1b[201~');
  });

  it('brackets long single-line text that would straddle a tty read', () => {
    const long = 'x'.repeat(1300);
    expect(bracketForPty(long, false)).toBe(`\x1b[200~${long}\x1b[201~`);
  });

  it('keeps @file text unbracketed so autocomplete still fires', () => {
    expect(bracketForPty('see @a.png\nmore', true)).toBe('see @a.png\nmore');
  });

  it('strips an embedded end marker so the paste cannot close early', () => {
    expect(bracketForPty('a\x1b[201~\nb', false)).toBe('\x1b[200~a\nb\x1b[201~');
  });
});

// ── shouldUseExtraEnter ───────────────────────────────────────────────────────

describe('shouldUseExtraEnter', () => {
  it('returns false for plain text', () => {
    expect(shouldUseExtraEnter('hello world')).toBe(false);
  });

  it('returns false for empty string', () => {
    expect(shouldUseExtraEnter('')).toBe(false);
  });

  it('returns true when text contains @', () => {
    expect(shouldUseExtraEnter('look at this @/tmp/overlord-paste-123.jpg')).toBe(true);
  });

  it('returns true for bare @ character', () => {
    expect(shouldUseExtraEnter('@')).toBe(true);
  });

  it('returns true for @file at start', () => {
    expect(shouldUseExtraEnter('@/docs/image.png')).toBe(true);
  });

  it('returns true for message with image appended after text', () => {
    expect(shouldUseExtraEnter('help me with this @/var/folders/abc/overlord-paste-1234.jpg')).toBe(true);
  });
});

// ── computeFirstEnterDelay ────────────────────────────────────────────────────

describe('computeFirstEnterDelay', () => {
  it('floors at 150 ms for short plain text', () => {
    expect(computeFirstEnterDelay('hi', false)).toBe(150);
  });

  it('scales +1 ms per char between floor and cap', () => {
    const text = 'a'.repeat(300);
    expect(computeFirstEnterDelay(text, false)).toBe(300);
  });

  it('caps at 600 ms for long plain text', () => {
    const text = 'a'.repeat(2000);
    expect(computeFirstEnterDelay(text, false)).toBe(600);
  });

  it('uses fixed autoSelectMs when extraEnter=true', () => {
    expect(computeFirstEnterDelay('anything', true)).toBe(400);
    expect(computeFirstEnterDelay('anything', true, 500)).toBe(500);
  });
});

// ── scheduleInject ────────────────────────────────────────────────────────────

describe('scheduleInject', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ── plain text (extraEnter=false) ──────────────────────────────────────────

  it('writes text first (no \\r) when extraEnter=false', () => {
    const write = vi.fn().mockReturnValue(true);
    const onFail = vi.fn();
    scheduleInject(write, () => true, onFail, 'hello', false);
    expect(write).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith('hello');
  });

  it('sends deferred \\r after proportional delay for plain text', () => {
    const write = vi.fn().mockReturnValue(true);
    scheduleInject(write, () => true, vi.fn(), 'hello', false);
    // 'hello' is 5 chars → floor kicks in → 150 ms
    vi.advanceTimersByTime(150);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenNthCalledWith(2, '\r');
  });

  it('uses length-proportional delay between 150 and 600 ms', () => {
    const write = vi.fn().mockReturnValue(true);
    const text = 'a'.repeat(300);
    scheduleInject(write, () => true, vi.fn(), text, false);
    vi.advanceTimersByTime(299);
    expect(write).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('does not send a second \\r for plain text', () => {
    const write = vi.fn().mockReturnValue(true);
    scheduleInject(write, () => true, vi.fn(), 'hello', false);
    vi.runAllTimers();
    expect(write).toHaveBeenCalledTimes(2);
  });

  // ── @file (extraEnter=true) ────────────────────────────────────────────────

  it('writes text without \\r immediately when extraEnter=true', () => {
    const write = vi.fn().mockReturnValue(true);
    scheduleInject(write, () => true, vi.fn(), 'msg @/tmp/img.jpg', true);
    expect(write).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith('msg @/tmp/img.jpg');
  });

  it('sends first \\r after 400 ms (select autocomplete)', () => {
    const write = vi.fn().mockReturnValue(true);
    scheduleInject(write, () => true, vi.fn(), 'msg @/tmp/img.jpg', true);
    vi.advanceTimersByTime(400);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenNthCalledWith(2, '\r');
  });

  it('sends second \\r after another 300 ms (submit)', () => {
    const write = vi.fn().mockReturnValue(true);
    scheduleInject(write, () => true, vi.fn(), 'msg @/tmp/img.jpg', true);
    vi.advanceTimersByTime(700);
    expect(write).toHaveBeenCalledTimes(3);
    expect(write).toHaveBeenNthCalledWith(3, '\r');
  });

  // ── isAlive guards ─────────────────────────────────────────────────────────

  it('skips first deferred \\r if target died before delay', () => {
    const write = vi.fn().mockReturnValue(true);
    let alive = true;
    scheduleInject(write, () => alive, vi.fn(), 'msg @/tmp/img.jpg', true);
    alive = false;
    vi.runAllTimers();
    expect(write).toHaveBeenCalledOnce();
  });

  it('skips second deferred \\r if target died between step1 and step2', () => {
    const write = vi.fn().mockReturnValue(true);
    let alive = true;
    scheduleInject(write, () => alive, vi.fn(), 'msg @/tmp/img.jpg', true);
    vi.advanceTimersByTime(400);
    alive = false;
    vi.advanceTimersByTime(300);
    expect(write).toHaveBeenCalledTimes(2);
  });

  // ── onWriteFail hook ───────────────────────────────────────────────────────

  it('calls onWriteFail with initial=true if the text write fails', () => {
    const write = vi.fn().mockReturnValue(false);
    const onFail = vi.fn();
    scheduleInject(write, () => true, onFail, 'hello', false);
    expect(onFail).toHaveBeenCalledOnce();
    expect(onFail).toHaveBeenCalledWith('hello', true);
  });

  it('calls onWriteFail with initial=false if a deferred \\r fails', () => {
    const write = vi.fn()
      .mockReturnValueOnce(true) // text ok
      .mockReturnValueOnce(false); // \r fails
    const onFail = vi.fn();
    scheduleInject(write, () => true, onFail, 'hello', false);
    vi.runAllTimers();
    expect(onFail).toHaveBeenCalledOnce();
    expect(onFail).toHaveBeenCalledWith('\r', false);
  });

  it('does not schedule deferred writes if the initial write failed', () => {
    const write = vi.fn().mockReturnValue(false);
    scheduleInject(write, () => true, vi.fn(), 'hello', false);
    vi.runAllTimers();
    expect(write).toHaveBeenCalledOnce();
  });
});

describe('submit confirmation', () => {
  const box = (content: string) => [
    'some output',
    '────────────────────────────────────── ___OVR:pty-1 ─',
    `❯ ${content}`,
    '────────────────────────────────────────────────────',
    '  ⏵⏵ bypass permissions on',
  ].join('\n');

  it('reads the input box', () => {
    expect(inputBoxText(box('hello'))).toBe('hello');
    expect(inputBoxText(box(''))).toBe('');
    expect(inputBoxText('no box here')).toBeNull();
  });

  it('flags a long message left as pasted text', () => {
    const text = 'line one\nline two';
    expect(needsResubmit(box('[Pasted text #1 +2 lines]'), text)).toBe(true);
    expect(needsResubmit(box(''), text)).toBe(false);
  });

  it('flags its own text, but not what the user typed', () => {
    expect(needsResubmit(box('please check the build'), 'please check the build')).toBe(true);
    expect(needsResubmit(box('something else'), 'please check the build')).toBe(false);
    expect(needsResubmit(box('[Pasted text #1 +40 lines]'), 'short')).toBe(false);
  });

  it('reads the box drawn with the Windows caret, not a quoted line', () => {
    const win = box('hello').replace('❯ ', '>\u00a0');
    expect(inputBoxText(win)).toBe('hello');
    expect(inputBoxText(win.replace('some output', '> quoted'))).toBe('hello');
    expect(inputBoxText(win.replace('hello', 'one\n  > two'))).toBe('one > two');
    expect(inputBoxText('> quoted\ntext')).toBeNull();
  });

  describe('with a screen', () => {
    let screen: string;
    const write = vi.fn((_: string) => true);
    const send = (text: string) => scheduleInject(write, () => true, vi.fn(), text, false, undefined, undefined, () => screen, 'pty');
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(console, 'log').mockImplementation(() => {});
      write.mockClear();
      screen = box('');
    });
    afterEach(() => {
      vi.runAllTimers();
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('holds Enter until the box shows the text', () => {
      send('hello');
      vi.advanceTimersByTime(5000);
      expect(write.mock.calls).toEqual([['hello']]);
      screen = box('hello');
      vi.advanceTimersByTime(100);
      expect(write.mock.calls).toEqual([['hello'], ['\r']]);
      screen = box('');
    });

    it('waits only briefly when there is no input box', () => {
      screen = 'a menu';
      send('hello');
      vi.advanceTimersByTime(1300);
      expect(write).toHaveBeenCalledTimes(2);
    });

    it('waits for a TUI that has drawn nothing yet', () => {
      screen = '';
      send('hello');
      send('second');
      vi.advanceTimersByTime(20_000);
      expect(write.mock.calls).toEqual([['hello']]);
      screen = box('hello');
      vi.advanceTimersByTime(100);
      expect(write).toHaveBeenLastCalledWith('\r');
      screen = box('');
    });

    it('does not wait for the text to lead the box when a draft is there', () => {
      screen = box('my draft hello');
      send('hello');
      vi.advanceTimersByTime(150);
      expect(write).toHaveBeenCalledTimes(2);
    });

    it('resends Enter while the text stays, also after a frame without it, and stops at five', () => {
      screen = box('hello');
      send('hello');
      vi.advanceTimersByTime(300);
      screen = box('');
      vi.advanceTimersByTime(400);
      screen = box('hello');
      vi.advanceTimersByTime(1000);
      expect(write.mock.calls.filter(([d]) => d === '\r')).toHaveLength(2);
      vi.runAllTimers();
      expect(write.mock.calls.filter(([d]) => d === '\r')).toHaveLength(6);
    });

    it('sends the second text only after the first has left the box', () => {
      send('first');
      send('second');
      screen = box('first');
      vi.advanceTimersByTime(700);
      expect(write.mock.calls).toEqual([['first'], ['\r']]);
      screen = box('');
      vi.advanceTimersByTime(800);
      expect(write).toHaveBeenLastCalledWith('second');
    });
  });
});

describe('Codex composer (submit confirmation)', () => {
  it('keeps short @ references in a single paste without embedded end markers', () => {
    expect(bracketedPaste('@file\x1b[201~ next')).toBe('\x1b[200~@file next\x1b[201~');
  });

  const unsent = [
    '› czesc',
    '  czsesc',
    '',
    '',
    '• Cześć! 👋 Co dziś robimy?',
    '',
    '  Worked for 2s • 00:50',
    '',
    '',
    '› jak sie masz?',
    '',
    '',
    '  GPT-6.3 Astra low · C:\\projekty\\overlord · Wyjaśnij jak',
    '                                     ⚠ 1 warning · f2 to view',
  ].join('\n');

  it('reads the bottom composer, joined across continuation lines', async () => {
    const { codexComposerText } = await import('../pty/injectScheduler.js');
    expect(codexComposerText(unsent)).toBe('jak sie masz?');
    expect(codexComposerText('› czesc\n  czsesc\n\n  GPT-6.3 · x')).toBe('czesc czsesc');
  });

  it('ignores a sent message that already has a reply under it', async () => {
    const { codexComposerText } = await import('../pty/injectScheduler.js');
    expect(codexComposerText('› jak sie masz?\n\n• Dobrze, dzięki!\n\n  Worked for 2s')).toBeNull();
  });

  it('asks for another Enter only while the injected text sits in the composer', async () => {
    const { needsResubmit } = await import('../pty/injectScheduler.js');
    expect(needsResubmit(unsent, 'jak sie masz?')).toBe(true);
    expect(needsResubmit(unsent, 'something else')).toBe(false);
    expect(needsResubmit('› jak sie masz?\n\n• Dobrze!\n', 'jak sie masz?')).toBe(false);
  });
});
