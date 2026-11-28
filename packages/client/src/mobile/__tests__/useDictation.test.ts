import { describe, it, expect } from 'vitest';
import { initialDictationLang, joinDictation, sessionTranscript } from '../useDictation';

describe('joinDictation', () => {
  it('uses the spoken text alone in an empty box', () => {
    expect(joinDictation('', ' hello there ')).toBe('hello there');
  });

  it('appends to what was typed, with one space', () => {
    expect(joinDictation('Fix the build', 'and push')).toBe('Fix the build and push');
    expect(joinDictation('Fix the build ', 'and push')).toBe('Fix the build and push');
    expect(joinDictation('Line one\n', 'line two')).toBe('Line one\nline two');
  });

  it('leaves the box alone until something is said', () => {
    expect(joinDictation('typed', '   ')).toBe('typed');
  });
});

describe('initialDictationLang', () => {
  it('prefers the stored choice', () => {
    expect(initialDictationLang('pl-PL', 'en-GB')).toBe('pl-PL');
  });

  it('follows the browser language otherwise', () => {
    expect(initialDictationLang(null, 'pl')).toBe('pl-PL');
    expect(initialDictationLang(null, 'de-DE')).toBe('en-US');
    expect(initialDictationLang('xx-XX', 'pl-PL')).toBe('pl-PL');
  });
});

describe('sessionTranscript', () => {
  const results = (...phrases: string[]) => {
    const list: Record<number, { 0: { transcript: string } }> & { length: number } = { length: phrases.length };
    phrases.forEach((p, i) => { list[i] = { 0: { transcript: p } }; });
    return list;
  };

  it('takes the latest restatement, not the sum of them (Chrome on Android)', () => {
    // What the phone sent for "a czy rozumiesz po polsku", one entry per word.
    const heard = results('a', 'a czy', 'a czy rozumiesz', 'a czy rozumiesz po', 'a czy rozumiesz po polsku');
    expect(sessionTranscript(heard)).toBe('a czy rozumiesz po polsku');
  });

  it('reads a single growing entry (desktop Chrome)', () => {
    expect(sessionTranscript(results(' hello there '))).toBe('hello there');
  });

  it('is empty before anything is heard', () => {
    expect(sessionTranscript(results())).toBe('');
  });
});

