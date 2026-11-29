import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { DICTATION_LANGS, useDictation, type DictationWords } from './useDictation';
import { resolveVoiceConfig, type VoiceInputConfig } from '../lib/voiceConfig';
import { addQuestionMarks, readAutoQuestion, writeAutoQuestion } from './punctuation';
import styles from './mobile.module.css';

const DRAFT_PREFIX = 'overlord:mobileDraft:';

function readDraft(key: string): string {
  try { return sessionStorage.getItem(DRAFT_PREFIX + key) ?? ''; } catch { return ''; }
}
function writeDraft(key: string, value: string): void {
  try {
    if (value) sessionStorage.setItem(DRAFT_PREFIX + key, value);
    else sessionStorage.removeItem(DRAFT_PREFIX + key);
  } catch { /* private mode */ }
}

/**
 * Message box. Enter makes a new line and only the button sends: on a touch
 * keyboard a send-on-Enter fires half-written messages at a running agent.
 */
/** The voice words from the desktop's settings, fetched once per page. Not in
 *  the lite snapshot, which carries only what the list needs. */
let wordsCache: Promise<DictationWords | null> | null = null;
function loadWords(): Promise<DictationWords | null> {
  wordsCache ??= fetch('/api/settings')
    .then(r => (r.ok ? r.json() as Promise<{ voiceInput?: Partial<VoiceInputConfig> }> : null))
    .then(s => {
      const cfg = resolveVoiceConfig(s?.voiceInput);
      return { stop: cfg.stopWord, cancel: cfg.cancelWord };
    })
    .catch(() => { wordsCache = null; return null; });
  return wordsCache;
}

/** How Chrome's Polish recognizer writes an English stop word: "over" comes
 *  out as "owal", "ower" or "owa" — the closest Polish words. Added to the stop word only while dictating in
 *  Polish, and only when the stop word is "over". */
const POLISH_SPELLINGS: Record<string, string[]> = { over: ['owal', 'ower', 'ołwer', 'łower', 'oweł', 'owa', 'owe'] };

export function wordsFor(words: DictationWords | null, lang: string): DictationWords | null {
  if (!words || !lang.startsWith('pl')) return words;
  const extra = words.stop.split(',').map(w => w.trim().toLowerCase()).flatMap(w => POLISH_SPELLINGS[w] ?? []);
  return extra.length ? { ...words, stop: [words.stop, ...extra].join(', ') } : words;
}

function dictationLang(): string {
  try { return localStorage.getItem('overlord:mobileDictationLang') ?? navigator.language; } catch { return navigator.language; }
}

function useDictationWords(): DictationWords | null {
  const [words, setWords] = useState<DictationWords | null>(null);
  useEffect(() => {
    let alive = true;
    void loadWords().then(w => { if (alive) setWords(w); });
    return () => { alive = false; };
  }, []);
  return words;
}

export function Composer({ draftKey, connected, compacting, onSend }: {
  draftKey: string;
  connected: boolean;
  compacting: boolean;
  onSend: (text: string) => boolean;
}) {
  const [text, setText] = useState(() => readDraft(draftKey));
  const [failed, setFailed] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  // Grow with the text up to the CSS max-height, then scroll inside.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  const onChange = useCallback((value: string) => {
    setText(value);
    setFailed(false);
    writeDraft(draftKey, value);
  }, [draftKey]);

  const sendText = useCallback((raw: string): void => {
    const value = raw.trim();
    if (!value) return;
    if (onSend(value)) {
      setText('');
      writeDraft(draftKey, '');
    } else {
      setFailed(true);
    }
  }, [onSend, draftKey]);

  // Voice note: speech lands in the box as text. Ending with the stop word
  // and a pause ("… over") sends it, as with the desktop's voice control;
  // the cancel word clears what was said.
  const words = useDictationWords();
  const [autoQuestion, setAutoQuestion] = useState(readAutoQuestion);
  const toggleAutoQuestion = () => setAutoQuestion(on => { writeAutoQuestion(!on); return !on; });
  const dictation = useDictation(onChange, {
    words: wordsFor(words, dictationLang()),
    onSend: sendText,
    shape: autoQuestion ? addQuestionMarks : undefined,
  });
  const toggleMic = () => { if (dictation.listening) dictation.stop(); else dictation.start(text); };

  const submit = useCallback(() => {
    // Sending mid-sentence: the phrase being heard is finished first.
    const finished = dictation.stop();
    sendText(finished ?? text);
  }, [text, sendText, dictation.stop]);

  const canSend = connected && !compacting && text.trim() !== '';
  const hint = !connected ? 'No connection. Your message stays in the box.'
    : compacting ? 'The agent is compacting context. Send in a moment.'
    : failed ? 'Could not send. Try again.'
    : dictation.error ? dictation.error
    : null;

  return (
    <footer className={styles.composer}>
      {hint && <div className={styles.composerHint} role="status">{hint}</div>}
      {dictation.listening && (
        <div className={styles.dictationBar} role="status">
          <span className={styles.dictationLive}>
            ● Listening{words?.stop ? <span className={styles.dictationTip}> · end with {words.stop.split(',').slice(0, 2).map(w => `“${w.trim()}”`).join(' / ')}</span> : null}
          </span>
          {DICTATION_LANGS.map(l => (
            <button
              key={l.code}
              className={`${styles.langBtn} ${dictation.lang === l.code ? styles.langBtnOn : ''}`}
              aria-pressed={dictation.lang === l.code}
              onClick={() => dictation.setLang(l.code, text)}
            >
              {l.label}
            </button>
          ))}
          <button
            className={`${styles.langBtn} ${autoQuestion ? styles.langBtnOn : ''}`}
            aria-pressed={autoQuestion}
            aria-label={autoQuestion ? 'Question marks: on' : 'Question marks: off'}
            title="Add ? to sentences that start with a question word"
            onClick={toggleAutoQuestion}
          >
            ?
          </button>
        </div>
      )}
      <div className={styles.composerRow}>
        <textarea
          ref={ref}
          className={styles.composerInput}
          rows={1}
          placeholder="Write a message…"
          aria-label="Message"
          enterKeyHint="enter"
          value={text}
          onChange={e => onChange(e.target.value)}
        />
        {dictation.supported && (
          <button
            className={`${styles.micBtn} ${dictation.listening ? styles.micBtnOn : ''}`}
            aria-pressed={dictation.listening}
            aria-label={dictation.listening ? 'Stop voice note' : 'Voice note: speak instead of typing'}
            onClick={toggleMic}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="9" y="3" width="6" height="11" rx="3" />
              <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
            </svg>
          </button>
        )}
        <button className={styles.sendBtn} disabled={!canSend} onClick={submit}>Send</button>
      </div>
    </footer>
  );
}
