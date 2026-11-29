// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_EMPTY_PHRASES, useDictation } from '../useDictation';
import { playCue } from '../../lib/voiceSounds';

vi.mock('../../lib/voiceSounds', () => ({ playCue: vi.fn(), unlockCues: vi.fn() }));
vi.mock('../cueSettings', () => ({ readCueSettings: () => cueSettings }));
let cueSettings = { sound: true, vibrate: false };

/** A recognizer that behaves like Chrome on Android: one session across
 *  pauses, every result restating the whole phrase, and no `onend` until
 *  stopped. */
class AndroidRecognition {
  static last: AndroidRecognition | null = null;
  lang = ''; continuous = false; interimResults = false;
  onresult: ((e: unknown) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onend: (() => void) | null = null;
  onaudiostart: (() => void) | null = null;
  aborted = false;
  private heard: string[] = [];
  constructor() { AndroidRecognition.last = this; }
  start() {}
  abort() { this.aborted = true; }
  /** Android ending the phrase on its own (silence, or after an empty result). */
  end() { this.onend?.(); }
  /** Android restating the session as exactly these results. */
  revise(phrases: string[], isFinal = false) {
    this.heard = [...phrases];
    const results = this.heard.map(t => ({ isFinal, 0: { transcript: t } }));
    this.onresult?.({ results });
  }
  say(phrase: string, isFinal = true) {
    this.heard.push(phrase);
    const results = Object.assign(this.heard.map(t => ({ isFinal, 0: { transcript: t } })), {});
    this.onresult?.({ results });
  }
}

let container: HTMLDivElement;
let root: Root;
let api: ReturnType<typeof useDictation>;
let box = '';
const sent: string[] = [];

function Probe() {
  api = useDictation(t => { box = t; }, { words: { stop: 'over', cancel: 'cancel' }, onSend: t => sent.push(t) });
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('webkitSpeechRecognition', AndroidRecognition);
  (window as unknown as { webkitSpeechRecognition: unknown }).webkitSpeechRecognition = AndroidRecognition;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(<Probe />));
  box = ''; sent.length = 0;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('voice note on Android (no phrase end)', () => {
  it('sends after "over" and a pause, without the word', () => {
    act(() => api.start(''));
    const rec = AndroidRecognition.last!;
    act(() => { rec.say('popraw testy'); rec.say('popraw testy over'); });
    expect(sent).toEqual([]);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(sent).toEqual(['popraw testy']);
    act(() => { vi.advanceTimersByTime(300); });
    expect(playCue).toHaveBeenLastCalledWith('send', 3.5);
    expect(rec.aborted).toBe(true);
    expect(api.listening).toBe(false);
  });

  it('keeps listening when more words follow "over"', () => {
    act(() => api.start(''));
    const rec = AndroidRecognition.last!;
    act(() => { rec.say('go over'); });
    act(() => { vi.advanceTimersByTime(300); rec.say('go over the plan'); });
    act(() => { vi.advanceTimersByTime(3000); });
    expect(sent).toEqual([]);
    expect(box).toBe('go over the plan');
  });

  it('appends to text typed before the voice note', () => {
    act(() => root.render(<Probe />));
    act(() => api.start('Typed'));
    const rec = AndroidRecognition.last!;
    act(() => { rec.say('i dalej over'); vi.advanceTimersByTime(1000); });
    expect(sent).toEqual(['Typed i dalej']);
  });

  it('restores the box on "cancel"', () => {
    act(() => api.start('Typed'));
    const rec = AndroidRecognition.last!;
    act(() => { rec.say('never mind cancel'); vi.advanceTimersByTime(1000); });
    expect(box).toBe('Typed');
    expect(sent).toEqual([]);
    act(() => { vi.advanceTimersByTime(300); });
    expect(playCue).toHaveBeenLastCalledWith('cancel', 3.5);
  });

  it('confirms with neither sound nor vibration when both are off', () => {
    cueSettings = { sound: false, vibrate: false };
    vi.mocked(playCue).mockClear();
    act(() => api.start(''));
    act(() => { AndroidRecognition.last!.say('gotowe over'); vi.advanceTimersByTime(1500); });
    expect(sent).toEqual(['gotowe']);
    expect(playCue).not.toHaveBeenCalled();
    cueSettings = { sound: true, vibrate: false };
  });

  it('replaces a recognizer that never opens the microphone', () => {
    act(() => api.start(''));
    const stuck = AndroidRecognition.last!;
    act(() => { vi.advanceTimersByTime(2100); });
    const fresh = AndroidRecognition.last!;
    expect(fresh).not.toBe(stuck);
    expect(stuck.aborted).toBe(true);
    expect(api.listening).toBe(true);
    act(() => { fresh.onaudiostart?.(); fresh.say('teraz działa'); });
    expect(box).toBe('teraz działa');
  });

  it('leaves a working recognizer alone', () => {
    act(() => api.start(''));
    const rec = AndroidRecognition.last!;
    act(() => { rec.onaudiostart?.(); vi.advanceTimersByTime(5000); });
    expect(AndroidRecognition.last).toBe(rec);
  });

  it('gives up after two retries and says so', () => {
    act(() => api.start(''));
    act(() => { vi.advanceTimersByTime(2100); });
    act(() => { vi.advanceTimersByTime(2100); });
    act(() => { vi.advanceTimersByTime(2100); });
    expect(api.error).toMatch(/did not start/);
  });

  it('still sends when a revision drops the stop word and adds nothing', () => {
    act(() => api.start(''));
    const rec = AndroidRecognition.last!;
    act(() => { rec.onaudiostart?.(); rec.say('popraw testy over', false); });
    act(() => { vi.advanceTimersByTime(400); rec.say('Popraw testy.'); });
    act(() => { vi.advanceTimersByTime(2000); });
    expect(sent).toEqual(['popraw testy']);
  });

  it('keeps the words shown when a result comes back empty', () => {
    act(() => api.start(''));
    const rec = AndroidRecognition.last!;
    act(() => { rec.say('popraw testy', false); });
    expect(box).toBe('popraw testy');
    act(() => { rec.revise([''], false); });
    expect(box).toBe('popraw testy');
    expect(api.listening).toBe(true);
  });

  it('listens again when a phrase ends with nothing heard', () => {
    act(() => api.start(''));
    const first = AndroidRecognition.last!;
    act(() => { first.revise([''], false); first.end(); });
    expect(api.listening).toBe(true);
    const second = AndroidRecognition.last!;
    expect(second).not.toBe(first);
    act(() => { second.say('popraw testy over'); });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(sent).toEqual(['popraw testy']);
  });

  it('switches off after several silent phrases in a row', () => {
    act(() => api.start(''));
    for (let i = 0; i <= MAX_EMPTY_PHRASES; i++) {
      expect(api.listening).toBe(true);
      act(() => { AndroidRecognition.last!.end(); });
    }
    expect(api.listening).toBe(false);
  });
});
