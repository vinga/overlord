import { useCallback, useEffect, useRef, useState } from 'react';
import { matchTrailingPhrase } from '../lib/voiceGrammar';

/** Languages the mic can be switched between. The first is the fallback. */
export const DICTATION_LANGS = [
  { code: 'en-US', label: 'EN' },
  { code: 'pl-PL', label: 'PL' },
] as const;
export type DictationLang = (typeof DICTATION_LANGS)[number]['code'];

const LANG_KEY = 'overlord:mobileDictationLang';

export function initialDictationLang(stored: string | null, browserLang: string): DictationLang {
  if (DICTATION_LANGS.some(l => l.code === stored)) return stored as DictationLang;
  return browserLang.toLowerCase().startsWith('pl') ? 'pl-PL' : 'en-US';
}

/** Text in the box when the mic started, joined with what has been said since. */
export function joinDictation(before: string, spoken: string): string {
  const said = spoken.trim();
  if (!said) return before;
  if (!before.trim()) return said;
  return /\s$/.test(before) ? before + said : `${before} ${said}`;
}

/** The stop / cancel words, as in the desktop's voice settings (comma-separated
 *  spellings, e.g. "over"). */
export interface DictationWords { stop: string; cancel: string }

export type PhraseOutcome =
  | { kind: 'continue'; text: string }
  | { kind: 'send'; text: string }
  | { kind: 'cancel' };

/**
 * What a finished phrase means. A phrase ends at a pause, so a stop word at
 * its end is "word + pause" — send, as on the desktop. A cancel word throws
 * away what this voice note added.
 */
export function phraseOutcome(before: string, phrase: string, words: DictationWords | null): PhraseOutcome {
  if (words && phrase) {
    if (words.cancel && matchTrailingPhrase(phrase, words.cancel).hit) return { kind: 'cancel' };
    const stop = words.stop ? matchTrailingPhrase(phrase, words.stop) : { hit: false, stripped: phrase };
    if (stop.hit) return { kind: 'send', text: joinDictation(before, stop.stripped) };
  }
  return { kind: 'continue', text: joinDictation(before, phrase) };
}

interface ResultList { length: number; [i: number]: { 0: { transcript: string } } }

/**
 * What one recognition session has heard so far.
 *
 * Only the LAST entry counts. Chrome on Android restates: every entry is the
 * whole phrase up to that point ("a", "a czy", "a czy rozumiesz"), each marked
 * final. Joining the entries — right on desktop Chrome, where they are separate
 * phrases — types the sentence out once per word. Sessions here are
 * single-phrase (`continuous = false`), so on every browser the last entry is
 * the phrase.
 */
export function sessionTranscript(results: ResultList): string {
  if (results.length === 0) return '';
  return results[results.length - 1][0].transcript.trim();
}

interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  abort(): void;
  onresult: ((e: { results: ResultList }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
}

function recognitionCtor(): (new () => Recognition) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function readLang(): DictationLang {
  let stored: string | null = null;
  try { stored = localStorage.getItem(LANG_KEY); } catch { /* private mode */ }
  return initialDictationLang(stored, typeof navigator !== 'undefined' ? navigator.language : 'en');
}

function explain(code: string): string | null {
  // Silence and our own abort() are how a voice note normally ends.
  if (code === 'no-speech' || code === 'aborted') return null;
  if (code === 'not-allowed' || code === 'service-not-allowed') {
    return 'Microphone is blocked. Allow it for this site in the browser settings.';
  }
  if (code === 'network') return 'Speech recognition needs an internet connection.';
  if (code === 'audio-capture') return 'No microphone found.';
  return `Speech recognition stopped (${code}).`;
}

/**
 * Voice note for the phone composer: the browser's speech recognition writes
 * into the message box while it listens. `onText` gets the whole text the box
 * should show every time the transcript changes, so the caller just sets it.
 *
 * It listens phrase by phrase. A phrase that ends with something said is kept
 * and the next one starts; a phrase that ends in silence stops the mic, so a
 * pause is enough to finish — no restart loop while nobody is talking.
 *
 * Its own recognizer rather than `lib/speechProvider`: that one is built for
 * the desktop voice agent (continuous sessions, wake words) and joins result
 * entries, which is exactly what Android's restating breaks.
 *
 * Chrome sends the microphone audio to Google while this runs.
 */
export function useDictation(onText: (text: string) => void, opts: {
  words?: DictationWords | null;
  /** The stop word ended a phrase: send this text. */
  onSend?: (text: string) => void;
} = {}) {
  const supported = recognitionCtor() !== null;
  const [listening, setListening] = useState(false);
  const [lang, setLangState] = useState<DictationLang>(readLang);
  const [error, setError] = useState<string | null>(null);

  const recRef = useRef<Recognition | null>(null);
  const wantRef = useRef(false);
  const langRef = useRef(lang);
  /** Text the box held before the phrase now being heard. */
  const beforeRef = useRef('');
  const phraseRef = useRef('');
  const onTextRef = useRef(onText);
  onTextRef.current = onText;
  const optsRef = useRef(opts);
  optsRef.current = opts;
  /** The box before this voice note started — what a cancel word restores. */
  const startTextRef = useRef('');

  const detach = (rec: Recognition | null) => {
    if (!rec) return;
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    try { rec.abort(); } catch { /* already ended */ }
  };

  const listen = useCallback(() => {
    const Ctor = recognitionCtor();
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = langRef.current;
    rec.continuous = false;
    rec.interimResults = true;
    phraseRef.current = '';
    rec.onresult = (e) => {
      phraseRef.current = sessionTranscript(e.results);
      onTextRef.current(joinDictation(beforeRef.current, phraseRef.current));
    };
    rec.onerror = (e) => {
      const message = explain(e.error);
      if (message) { setError(message); wantRef.current = false; }
    };
    rec.onend = () => {
      if (recRef.current !== rec) return;
      recRef.current = null;
      const heard = phraseRef.current !== '';
      const outcome = phraseOutcome(beforeRef.current, phraseRef.current, optsRef.current.words ?? null);
      phraseRef.current = '';
      if (outcome.kind === 'cancel') {
        onTextRef.current(startTextRef.current);
        wantRef.current = false;
        setListening(false);
        return;
      }
      beforeRef.current = outcome.text;
      if (outcome.kind === 'send') {
        onTextRef.current(outcome.text);
        wantRef.current = false;
        setListening(false);
        optsRef.current.onSend?.(outcome.text);
        return;
      }
      onTextRef.current(outcome.text);
      if (wantRef.current && heard) { listen(); return; }
      wantRef.current = false;
      setListening(false);
    };
    recRef.current = rec;
    try {
      rec.start();
    } catch {
      recRef.current = null;
      wantRef.current = false;
      setListening(false);
    }
  }, []);

  const stop = useCallback(() => {
    wantRef.current = false;
    const rec = recRef.current;
    recRef.current = null;
    detach(rec);
    phraseRef.current = '';
    setListening(false);
  }, []);

  /** `current` is the text in the box right now; speech is appended to it. */
  const start = useCallback((current: string) => {
    detach(recRef.current);
    recRef.current = null;
    beforeRef.current = current;
    startTextRef.current = current;
    setError(null);
    wantRef.current = true;
    setListening(true);
    listen();
  }, [listen]);

  /** Switch language. While listening, the text so far is kept and the
   *  recognizer restarts in the new language. */
  const setLang = useCallback((next: DictationLang, current: string) => {
    langRef.current = next;
    setLangState(next);
    try { localStorage.setItem(LANG_KEY, next); } catch { /* private mode */ }
    if (wantRef.current) start(current);
  }, [start]);

  // Leaving the conversation must release the microphone.
  useEffect(() => () => { wantRef.current = false; detach(recRef.current); recRef.current = null; }, []);

  return { supported, listening, lang, error, start, stop, setLang };
}
