// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDictation } from '../useDictation';
import { addQuestionMarks } from '../punctuation';

/** A recognizer that behaves like Chrome on Android: one session across
 *  pauses, every result restating the whole phrase, and no `onend` until
 *  stopped. */
class AndroidRecognition {
  static last: AndroidRecognition | null = null;
  lang = ''; continuous = false; interimResults = false;
  onresult: ((e: unknown) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onend: (() => void) | null = null;
  aborted = false;
  private heard: string[] = [];
  constructor() { AndroidRecognition.last = this; }
  start() {}
  abort() { this.aborted = true; }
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
let shape: ((p: string) => string) | undefined;

function Probe() {
  api = useDictation(t => { box = t; }, { words: { stop: 'over, odbiór', cancel: 'cancel' }, onSend: t => sent.push(t), shape });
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
  box = ''; sent.length = 0; shape = undefined;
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
  });

  it('adds a question mark when switched on, and not when off', () => {
    shape = addQuestionMarks;
    act(() => root.render(<Probe />));
    act(() => api.start(''));
    act(() => { AndroidRecognition.last!.say('czy to działa odbiór'); vi.advanceTimersByTime(1000); });
    expect(sent).toEqual(['czy to działa?']);

    shape = undefined;
    act(() => root.render(<Probe />));
    act(() => api.start(''));
    act(() => { AndroidRecognition.last!.say('czy to działa odbiór'); vi.advanceTimersByTime(1000); });
    expect(sent).toEqual(['czy to działa?', 'czy to działa']);
  });

  it('finishes the phrase in progress when stopped by hand', () => {
    shape = addQuestionMarks;
    act(() => root.render(<Probe />));
    act(() => api.start(''));
    act(() => { AndroidRecognition.last!.say('jak to wygląda'); });
    let finished: string | null = null;
    act(() => { finished = api.stop(); });
    expect(finished).toBe('jak to wygląda?');
    expect(box).toBe('jak to wygląda?');
  });
});

