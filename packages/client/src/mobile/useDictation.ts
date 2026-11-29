import { useCallback, useEffect, useRef, useState } from 'react';
import { matchTrailingPhrase } from '../lib/voiceGrammar';
import { INTERIM_STOP_PAUSE_MS, STOP_PAUSE_MS, parseLanguages, type VoiceLanguage } from '../lib/voiceConfig';
import { playCue, unlockCues } from '../lib/voiceSounds';
import { readCueSettings } from './cueSettings';

/** Languages the mic switches between when Settings name none. */
export const DEFAULT_DICTATION_LANGS: VoiceLanguage[] = parseLanguages(undefined);

const LANG_KEY = 'overlord:mobileDictationLang';

/** The stored choice while it is still offered; else the offered language of
 *  the browser's; else the first one (Settings → Voice → Languages). */
export function initialDictationLang(stored: string | null, browserLang: string, langs: VoiceLanguage[] = DEFAULT_DICTATION_LANGS): string {
  const found = langs.find(l => l.code.toLowerCase() === stored?.toLowerCase());
  if (found) return found.code;
  const primary = browserLang.split('-')[0].toLowerCase();
  return (langs.find(l => l.code.split('-')[0].toLowerCase() === primary) ?? langs[0] ?? DEFAULT_DICTATION_LANGS[0]).code;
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
/** Equal ignoring case, punctuation and spacing — how a revision restates
 *  the same words. */
export function sameWords(a: string, b: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return norm(a) === norm(b);
}

export function phraseOutcome(before: string, phrase: string, words: DictationWords | null): PhraseOutcome {
  if (words && phrase) {
    if (words.cancel && matchTrailingPhrase(phrase, words.cancel).hit) return { kind: 'cancel' };
    const stop = words.stop ? matchTrailingPhrase(phrase, words.stop) : { hit: false, stripped: phrase };
    if (stop.hit) return { kind: 'send', text: joinDictation(before, stop.stripped) };
  }
  return { kind: 'continue', text: joinDictation(before, phrase) };
}

/** Spoken punctuation, in both languages whatever the recognizer's language:
 *  the recognizer returns words only, never a "?" of its own. */
export const SPOKEN_QUESTION_MARK = ['question mark', 'znak zapytania', 'pytajnik'];

const SPOKEN_QUESTION_RE = new RegExp(
  `\\s*(?:^|(?<=\\s))(?:${SPOKEN_QUESTION_MARK.map(w => w.replace(/ /g, '\\s+')).join('|')})(?=$|[\\s.,!?])[.,]?`,
  'giu',
);

/** "czy to działa znak zapytania" → "czy to działa?" */
export function spokenPunctuation(text: string): string {
  return text.replace(SPOKEN_QUESTION_RE, '?').replace(/\?{2,}/g, '?').trim();
}

interface ResultList { length: number; [i: number]: { isFinal?: boolean; 0: { transcript: string } } }

/** How long a trailing stop word must stand with nothing said after it before
 *  it counts: shorter once Chrome has finalized the words, longer while they
 *  are still a guess ("over" may yet become "overall"). */
export function stopPauseMs(isFinal: boolean): number {
  return isFinal ? STOP_PAUSE_MS + 300 : INTERIM_STOP_PAUSE_MS;
}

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
  onaudiostart?: (() => void) | null;
  onsoundstart?: (() => void) | null;
  onspeechstart?: (() => void) | null;
}

/** A recognizer that has not opened the microphone by then is stuck (it
 *  happens on Android, mostly right after the previous one was stopped):
 *  replaced by a fresh one, as tapping the mic off and on did by hand. */
export const MIC_START_TIMEOUT_MS = 2000;
/** Phrases in a row that may end with nothing heard before listening stops.
 *  Android ends a phrase on a few seconds of silence — or on a stray empty
 *  result — and one such end used to switch the microphone off mid-note. */
export const MAX_EMPTY_PHRASES = 3;
const MAX_MIC_RESTARTS = 2;

function recognitionCtor(): (new () => Recognition) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/**
 * Confirm a spoken send / cancel with the voice-control blip. Louder than the
 * desktop's (a phone speaker, at arm's length) and a moment after the
 * recognizer lets go of the microphone — while it holds it, Android can route
 * or duck page audio so the blip is lost.
 */
function phoneCue(cue: 'send' | 'cancel'): void {
  // Sound, vibration, both or neither: chosen in the voice sheet (ⓘ).
  const { sound, vibrate } = readCueSettings();
  if (vibrate) { try { navigator.vibrate?.(cue === 'send' ? 30 : [20, 60, 20]); } catch { /* no vibration */ } }
  if (sound) setTimeout(() => playCue(cue, 3.5), 180);
}

function readLang(langs: VoiceLanguage[]): string {
  let stored: string | null = null;
  try { stored = localStorage.getItem(LANG_KEY); } catch { /* private mode */ }
  return initialDictationLang(stored, typeof navigator !== 'undefined' ? navigator.language : 'en', langs);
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
  /** Settings → Voice → Languages; absent while they load. */
  langs?: VoiceLanguage[];
  /** The stop word ended a phrase: send this text. */
  onSend?: (text: string) => void;
} = {}) {
  const supported = recognitionCtor() !== null;
  const [listening, setListening] = useState(false);
  const langs = opts.langs ?? DEFAULT_DICTATION_LANGS;
  const [lang, setLangState] = useState<string>(() => readLang(langs));
  const [error, setError] = useState<string | null>(null);
  /** What the recognizer last said and what was made of it — for the test
   *  readout in the listening bar. */
  const [debug, setDebug] = useState('');

  const recRef = useRef<Recognition | null>(null);
  const wantRef = useRef(false);
  const langRef = useRef(lang);
  // The list arrives after the first render, and Settings may drop the
  // language in use: fall back without overwriting the stored choice.
  const langKey = langs.map(l => l.code).join(',');
  useEffect(() => {
    if (langs.some(l => l.code === langRef.current)) return;
    const next = readLang(langs);
    langRef.current = next;
    setLangState(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [langKey]);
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

  // A trailing stop / cancel word acts after a pause we time ourselves. The
  // phrase ending cannot be relied on: Chrome on Android keeps one recognition
  // going across pauses, so "… over" waited for an end that came only when
  // the speaker stopped talking altogether — or never, if they went on.
  const pauseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startWatch = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartsRef = useRef(0);
  const emptyRef = useRef(0);
  const clearStartWatch = () => { if (startWatch.current) { clearTimeout(startWatch.current); startWatch.current = null; } };
  const clearPause = () => { if (pauseTimer.current) { clearTimeout(pauseTimer.current); pauseTimer.current = null; } };
  /** The send / cancel waiting out its pause, if any. */
  const pendingRef = useRef<PhraseOutcome | null>(null);

  /** Act on a stop or cancel word: end listening, then send or restore. */
  const finish = useCallback((outcome: PhraseOutcome) => {
    clearPause();
    clearStartWatch();
    wantRef.current = false;
    const rec = recRef.current;
    recRef.current = null;
    if (rec) { rec.onresult = null; rec.onerror = null; rec.onend = null; try { rec.abort(); } catch { /* ended */ } }
    phraseRef.current = '';
    setListening(false);
    // The desktop voice control's quiet blips: a rising one for sent, a
    // falling one for cancelled — the screen may not be in view.
    setDebug(outcome.kind === 'cancel' ? 'cancel word → cleared' : outcome.kind === 'send' ? `stop word → sent: “${outcome.text}”` : '');
    if (outcome.kind === 'cancel') { phoneCue('cancel'); onTextRef.current(startTextRef.current); return; }
    beforeRef.current = outcome.text;
    onTextRef.current(outcome.text);
    if (outcome.kind === 'send') { phoneCue('send'); optsRef.current.onSend?.(outcome.text); }
  }, []);

  const listen = useCallback(() => {
    const Ctor = recognitionCtor();
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = langRef.current;
    rec.continuous = false;
    rec.interimResults = true;
    phraseRef.current = '';
    rec.onresult = (e) => {
      clearStartWatch();
      const next = spokenPunctuation(sessionTranscript(e.results));
      // An empty result says nothing new; taken at face value it would wipe
      // the words already shown, and the phrase would end as "nothing heard".
      if (next.trim() === '') {
        setDebug(phraseRef.current ? `empty result ignored, keeping “${phraseRef.current}”` : 'empty result');
        return;
      }
      emptyRef.current = 0;
      phraseRef.current = next;
      onTextRef.current(joinDictation(beforeRef.current, phraseRef.current));
      // Any new words reset the pause; a stop word at the end starts it.
      const outcome = phraseOutcome(beforeRef.current, phraseRef.current, optsRef.current.words ?? null);
      const lastResult = e.results[e.results.length - 1];
      const heard = `heard (${lastResult?.isFinal ? 'final' : 'guess'}): “${phraseRef.current}”`;
      if (outcome.kind === 'continue') {
        const keep = pendingRef.current && pendingRef.current.kind !== 'cancel' && sameWords(outcome.text, pendingRef.current.text);
        setDebug(`${heard} · ${keep ? 'stop word dropped by a revision, still sending' : pendingRef.current ? 'more words, send called off' : 'no stop word'}`);
        // Android revises a phrase after the fact and sometimes drops the last
        // word from the final version: "… odbiór" becomes "…". Nothing new was
        // said, so the stop word still stands and the pending send goes on.
        const pending = pendingRef.current;
        if (pending && pending.kind !== 'cancel' && sameWords(outcome.text, pending.text)) return;
        clearPause();
        pendingRef.current = null;
        return;
      }
      clearPause();
      pendingRef.current = outcome;
      const last = e.results[e.results.length - 1];
      setDebug(`${heard} · ${outcome.kind} word, waiting ${stopPauseMs(last?.isFinal === true)} ms`);
      pauseTimer.current = setTimeout(() => {
        pendingRef.current = null;
        if (recRef.current === rec) finish(outcome);
      }, stopPauseMs(last?.isFinal === true));
    };
    rec.onerror = (e) => {
      const message = explain(e.error);
      if (message) { setError(message); wantRef.current = false; }
    };
    rec.onend = () => {
      if (recRef.current !== rec) return;
      setDebug(d => `${d} · phrase ended`);
      clearPause();
      clearStartWatch();
      recRef.current = null;
      const heard = phraseRef.current !== '';
      const outcome = phraseOutcome(beforeRef.current, phraseRef.current, optsRef.current.words ?? null);
      phraseRef.current = '';
      if (outcome.kind === 'cancel') {
        phoneCue('cancel');
        onTextRef.current(startTextRef.current);
        wantRef.current = false;
        setListening(false);
        return;
      }
      beforeRef.current = outcome.text;
      if (outcome.kind === 'send') {
        phoneCue('send');
        onTextRef.current(outcome.text);
        wantRef.current = false;
        setListening(false);
        optsRef.current.onSend?.(outcome.text);
        return;
      }
      onTextRef.current(outcome.text);
      if (wantRef.current && !heard && emptyRef.current < MAX_EMPTY_PHRASES) {
        emptyRef.current += 1;
        setDebug(d => `${d} · nothing heard, listening again (${emptyRef.current}/${MAX_EMPTY_PHRASES})`);
        listen();
        return;
      }
      if (wantRef.current && heard) { listen(); return; }
      if (wantRef.current) setDebug(d => `${d} · silent too long, microphone off`);
      wantRef.current = false;
      setListening(false);
    };
    // Watch the start: the microphone must open within MIC_START_TIMEOUT_MS.
    clearStartWatch();
    const alive = () => { clearStartWatch(); restartsRef.current = 0; };
    rec.onaudiostart = alive;
    rec.onsoundstart = alive;
    rec.onspeechstart = alive;
    startWatch.current = setTimeout(() => {
      startWatch.current = null;
      if (recRef.current !== rec || !wantRef.current) return;
      if (restartsRef.current >= MAX_MIC_RESTARTS) {
        setError('The microphone did not start. Tap it off and on.');
        return;
      }
      restartsRef.current += 1;
      setDebug(`mic did not open in ${MIC_START_TIMEOUT_MS} ms → restarted (${restartsRef.current})`);
      detach(rec);
      recRef.current = null;
      listen();
    }, MIC_START_TIMEOUT_MS);

    recRef.current = rec;
    try {
      rec.start();
    } catch {
      clearStartWatch();
      recRef.current = null;
      wantRef.current = false;
      setListening(false);
    }
  }, []);

  const stop = useCallback(() => {
    clearPause();
    clearStartWatch();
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
    unlockCues();
    restartsRef.current = 0;
    emptyRef.current = 0;
    setDebug('started');
    beforeRef.current = current;
    startTextRef.current = current;
    setError(null);
    wantRef.current = true;
    setListening(true);
    listen();
  }, [listen]);

  /** Switch language. While listening, the text so far is kept and the
   *  recognizer restarts in the new language. */
  const setLang = useCallback((next: string, current: string) => {
    langRef.current = next;
    setLangState(next);
    try { localStorage.setItem(LANG_KEY, next); } catch { /* private mode */ }
    if (wantRef.current) start(current);
  }, [start]);

  // Leaving the conversation must release the microphone.
  useEffect(() => () => { clearPause(); clearStartWatch(); wantRef.current = false; detach(recRef.current); recRef.current = null; }, []);

  return { supported, listening, lang, error, start, stop, setLang, debug };
}
