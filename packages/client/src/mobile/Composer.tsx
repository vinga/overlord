import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { DEFAULT_DICTATION_LANGS, SPOKEN_QUESTION_MARK, useDictation, type DictationWords } from './useDictation';
import { readCueSettings, readVoiceDebug, writeCueSettings, writeVoiceDebug, type CueSettings } from './cueSettings';
import { parseLanguages, resolveVoiceConfig, type VoiceInputConfig, type VoiceLanguage } from '../lib/voiceConfig';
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
/** The voice words and languages from the desktop's settings, fetched once
 *  per page. Not in the lite snapshot, which carries only what the list needs. */
interface VoiceSettings { words: DictationWords; langs: VoiceLanguage[] }
let voiceCache: Promise<VoiceSettings | null> | null = null;
function loadVoice(): Promise<VoiceSettings | null> {
  voiceCache ??= fetch('/api/settings')
    .then(r => (r.ok ? r.json() as Promise<{ voiceInput?: Partial<VoiceInputConfig> }> : null))
    .then(s => {
      const cfg = resolveVoiceConfig(s?.voiceInput);
      return { words: { stop: cfg.stopWord, cancel: cfg.cancelWord }, langs: parseLanguages(cfg.languages) };
    })
    .catch(() => { voiceCache = null; return null; });
  return voiceCache;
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

function useVoiceSettings(): VoiceSettings | null {
  const [voice, setVoice] = useState<VoiceSettings | null>(null);
  useEffect(() => {
    let alive = true;
    void loadVoice().then(v => { if (alive) setVoice(v); });
    return () => { alive = false; };
  }, []);
  return voice;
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
  const followDictationRef = useRef(false);

  // Grow with the text up to the CSS max-height, then scroll inside.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
    if (followDictationRef.current) {
      // Move only the input's viewport: do not focus it or open the keyboard.
      el.setSelectionRange(el.value.length, el.value.length);
      el.scrollTop = el.scrollHeight;
      followDictationRef.current = false;
    }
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
  const voice = useVoiceSettings();
  const words = voice?.words ?? null;
  const onDictationText = useCallback((value: string) => {
    followDictationRef.current = true;
    onChange(value);
  }, [onChange]);
  const dictation = useDictation(onDictationText, { words: wordsFor(words, dictationLang()), langs: voice?.langs, onSend: sendText });
  const [helpOpen, setHelpOpen] = useState(false);
  const [cues, setCuesState] = useState<CueSettings>(readCueSettings);
  const setCues = (next: CueSettings) => { setCuesState(next); writeCueSettings(next); };
  const [showDebug, setShowDebug] = useState(readVoiceDebug);
  const toggleDebug = () => setShowDebug(on => { writeVoiceDebug(!on); return !on; });
  const quote = (setting: string | undefined, max = 3) =>
    (setting ?? '').split(',').map(w => w.trim()).filter(Boolean).slice(0, max).map(w => `“${w}”`).join(' / ');
  const toggleMic = () => { if (dictation.listening) dictation.stop(); else dictation.start(text); };

  const submit = useCallback(() => {
    dictation.stop();
    sendText(text);
  }, [text, sendText, dictation.stop]);

  const canSend = connected && !compacting && text.trim() !== '';
  const hint = !connected ? 'No connection. Your message stays in the box.'
    : compacting ? 'The agent is compacting context. Send in a moment.'
    : failed ? 'Could not send. Try again.'
    : dictation.error ? dictation.error
    : null;

  return (
    <footer className={styles.composer}>
      {helpOpen && (
        <div className={styles.sheetBackdrop} onClick={() => setHelpOpen(false)}>
          <div className={styles.sheet} role="dialog" aria-label="Voice commands" onClick={e => e.stopPropagation()}>
            <div className={styles.sheetTitle}>Voice commands</div>
            <dl className={styles.cmdList}>
              <dt>Send</dt>
              <dd>end with {quote(words?.stop) || '“over”'}, then pause</dd>
              <dt>Cancel</dt>
              <dd>end with {quote(words?.cancel) || '“cancel”'}</dd>
              <dt>?</dt>
              <dd>say {quote(SPOKEN_QUESTION_MARK.join(','))}</dd>
            </dl>
            <p className={styles.cmdNote}>All of them work in English and Polish dictation alike.</p>
            <div className={styles.sheetSubtitle}>When a voice note is sent or cancelled</div>
            <div className={styles.toggleRow}>
              <button className={`${styles.langBtn} ${cues.sound ? styles.langBtnOn : ''}`} aria-pressed={cues.sound}
                onClick={() => setCues({ ...cues, sound: !cues.sound })}>Sound</button>
              <button className={`${styles.langBtn} ${cues.vibrate ? styles.langBtnOn : ''}`} aria-pressed={cues.vibrate}
                onClick={() => setCues({ ...cues, vibrate: !cues.vibrate })}>Vibration</button>
            </div>
            <div className={styles.toggleRow}>
              <button className={`${styles.langBtn} ${showDebug ? styles.langBtnOn : ''}`} aria-pressed={showDebug}
                onClick={toggleDebug}>Show what was heard (testing)</button>
            </div>
            <button className={styles.secondaryBtn} onClick={() => setHelpOpen(false)}>Close</button>
          </div>
        </div>
      )}
      {hint && <div className={styles.composerHint} role="status">{hint}</div>}
      {showDebug && dictation.debug && (
        <div className={styles.voiceDebug} aria-live="off">{dictation.debug}</div>
      )}
      {dictation.listening && (
        <div className={styles.dictationBar} role="status">
          <span className={styles.dictationLive}>● Listening</span>
          {/* The voice commands, one tap away: visible while dictating, and
              out of the conversation's way until asked for. */}
          <button className={styles.langBtn} onClick={() => setHelpOpen(true)} aria-label="Voice commands">
            ⓘ
          </button>
          {(voice?.langs ?? DEFAULT_DICTATION_LANGS).map(l => (
            <button
              key={l.code}
              className={`${styles.langBtn} ${dictation.lang === l.code ? styles.langBtnOn : ''}`}
              aria-pressed={dictation.lang === l.code}
              onClick={() => dictation.setLang(l.code, text)}
            >
              {l.label}
            </button>
          ))}
        </div>
      )}
      <div className={styles.composerRow}>
        <div className={styles.composerField}>
          <textarea
            ref={ref}
            className={`${styles.composerInput} ${dictation.supported ? styles.composerInputWithMic : ''}`}
            rows={1}
            placeholder="Write a message…"
            aria-label="Message"
            enterKeyHint="enter"
            value={text}
            onChange={e => { followDictationRef.current = false; onChange(e.target.value); }}
          />
          {dictation.supported && (
            <button
              className={`${styles.micBtn} ${dictation.listening ? styles.micBtnOn : ''}`}
              aria-pressed={dictation.listening}
              aria-label={dictation.listening ? 'Stop voice note' : 'Voice note: speak instead of typing'}
              onClick={toggleMic}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="9" y="3" width="6" height="11" rx="3" />
                <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
              </svg>
            </button>
          )}
        </div>
        <button className={styles.sendBtn} disabled={!canSend} onClick={submit}>Send</button>
      </div>
    </footer>
  );
}
