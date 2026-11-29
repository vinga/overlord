import { describe, it, expect } from 'vitest';
import { parseLanguages } from '../../lib/voiceConfig';
import { initialDictationLang, joinDictation, sessionTranscript, phraseOutcome, stopPauseMs, spokenPunctuation, sameWords } from '../useDictation';
import { wordsFor } from '../Composer';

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

  it('offers only the configured languages', () => {
    const langs = parseLanguages('de-DE, pl-PL');
    expect(initialDictationLang('en-US', 'en-GB', langs)).toBe('de-DE');
    expect(initialDictationLang(null, 'pl', langs)).toBe('pl-PL');
    expect(initialDictationLang('de-de', 'en', langs)).toBe('de-DE');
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

describe('phraseOutcome', () => {
  const words = { stop: 'over', cancel: 'cancel' };

  it('sends when a phrase ends with the stop word, without the word', () => {
    expect(phraseOutcome('', 'fix the build over', words)).toEqual({ kind: 'send', text: 'fix the build' });
    expect(phraseOutcome('Typed first', 'and push it over', words)).toEqual({ kind: 'send', text: 'Typed first and push it' });
  });

  it('works in Polish sentences too', () => {
    expect(phraseOutcome('', 'popraw testy over', words)).toEqual({ kind: 'send', text: 'popraw testy' });
  });

  it('does not send when the word is inside the phrase', () => {
    expect(phraseOutcome('', 'go over the plan again', words)).toEqual({ kind: 'continue', text: 'go over the plan again' });
  });

  it('cancels on the cancel word', () => {
    expect(phraseOutcome('typed', 'never mind cancel', words)).toEqual({ kind: 'cancel' });
  });

  it('just appends while the words are not known yet', () => {
    expect(phraseOutcome('a', 'b over', null)).toEqual({ kind: 'continue', text: 'a b over' });
  });
});

describe('wordsFor (Polish spellings of the stop word)', () => {
  const words = { stop: 'over', cancel: 'cancel' };
  it('adds what the Polish recognizer writes for "over"', () => {
    const pl = wordsFor(words, 'pl-PL')!;
    expect(phraseOutcome('', 'nie łapie tego owal', pl)).toEqual({ kind: 'send', text: 'nie łapie tego' });
    expect(phraseOutcome('', 'teraz mi to wykryło owa', pl)).toEqual({ kind: 'send', text: 'teraz mi to wykryło' });
  });
  it('leaves English dictation and other stop words alone', () => {
    expect(wordsFor(words, 'en-US')).toBe(words);
    expect(wordsFor({ stop: 'send', cancel: 'cancel' }, 'pl-PL')).toEqual({ stop: 'send', cancel: 'cancel' });
  });
});

describe('stopPauseMs', () => {
  it('waits longer while the words are still a guess', () => {
    expect(stopPauseMs(false)).toBeGreaterThan(stopPauseMs(true));
    expect(stopPauseMs(true)).toBeGreaterThanOrEqual(500);
  });
});

describe('spokenPunctuation', () => {
  it('turns the spoken question mark into "?" in both languages', () => {
    expect(spokenPunctuation('czy to działa znak zapytania')).toBe('czy to działa?');
    expect(spokenPunctuation('czy to działa pytajnik')).toBe('czy to działa?');
    expect(spokenPunctuation('does it work question mark')).toBe('does it work?');
    expect(spokenPunctuation('Czy to działa Znak zapytania.')).toBe('Czy to działa?');
  });

  it('works mid-text and before the stop word', () => {
    expect(spokenPunctuation('czy to działa znak zapytania a tamto też')).toBe('czy to działa? a tamto też');
    expect(phraseOutcome('', spokenPunctuation('czy to działa znak zapytania odbiór'), { stop: 'over, odbiór', cancel: 'cancel' }))
      .toEqual({ kind: 'send', text: 'czy to działa?' });
  });

  it('leaves other words alone', () => {
    expect(spokenPunctuation('to jest znak drogowy')).toBe('to jest znak drogowy');
    expect(spokenPunctuation('the question is')).toBe('the question is');
  });
});

describe('sameWords', () => {
  it('ignores case, punctuation and spacing', () => {
    expect(sameWords('popraw testy', 'Popraw  testy.')).toBe(true);
    expect(sameWords('popraw testy', 'popraw testy jutro')).toBe(false);
  });
});

