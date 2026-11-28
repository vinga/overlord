import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { DICTATION_LANGS, useDictation } from './useDictation';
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

  // Voice note: speech lands in the box as text, to be read and sent by hand.
  const dictation = useDictation(onChange);
  const toggleMic = () => { if (dictation.listening) dictation.stop(); else dictation.start(text); };

  const submit = useCallback(() => {
    const value = text.trim();
    if (!value) return;
    dictation.stop();
    if (onSend(value)) {
      setText('');
      writeDraft(draftKey, '');
    } else {
      setFailed(true);
    }
  }, [text, onSend, draftKey, dictation.stop]);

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
          <span className={styles.dictationLive}>● Listening</span>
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
