/**
 * Client mirror of the server's VoiceInputConfig. The server owns validation
 * (`globalSettingsStore.sanitizeVoice`); this file owns the defaults used when a
 * key is absent, and the precedence rule for a per-session override.
 *
 * Keep the shape and the defaults in sync with
 * `packages/server/src/session/globalSettingsStore.ts`.
 */

export type VoiceActivation = 'push' | 'wake';

/** Read-aloud engine: Chrome's speechSynthesis, or Kokoro running locally in the browser. */
export type TtsEngine = 'chrome' | 'kokoro';

/** Speech-to-text engine: Chrome Web Speech API, or Apple on-device recognition
 *  via the native helper on the server's Mac. */
export type SpeechEngine = 'webspeech' | 'macos';

export interface VoiceInputConfig {
  enabled: boolean;
  provider: SpeechEngine;
  activation: VoiceActivation;
  lang: string;
  /** Languages the mic can be switched between: comma-separated BCP-47 tags. */
  languages: string;
  /** macOS engine only: a language with no on-device model goes through Chrome. */
  macFallback: boolean;
  startWord: string;
  stopWord: string;
  cancelWord: string;
  wakeOnWorkerName: boolean;
  maxUtteranceMs: number;
  nameMatchFloor: number;
  soundCues: boolean;
  speakReplies: boolean;
  listenAfterReply: boolean;
  /** Push-to-talk: after a send, reopen capture for the next message. */
  stayOnAfterSend: boolean;
  /** Engine for reading replies aloud. */
  ttsEngine: TtsEngine;
  /** Kokoro voice id, e.g. `af_heart`. */
  kokoroVoice: string;
}

export const VOICE_DEFAULTS: VoiceInputConfig = {
  enabled: false,
  provider: 'webspeech',
  activation: 'push',
  lang: 'en-US',
  languages: 'en-US, pl-PL',
  macFallback: true,
  // Spellings Chrome often hears for the start word.
  startWord: 'overlord, overload, over lord',
  // "go" is misheard as "goal" (and is a common Polish word); "over" is not.
  stopWord: 'over',
  cancelWord: 'cancel',
  wakeOnWorkerName: true,
  maxUtteranceMs: 30000,
  nameMatchFloor: 0.72,
  soundCues: true,
  speakReplies: false,
  listenAfterReply: false,
  stayOnAfterSend: false,
  ttsEngine: 'chrome',
  kokoroVoice: 'af_heart',
};

/** Minimum silence before a trailing stop word counts as a commit. Without it,
 *  "overlord go ahead and fix the injector" would commit on the second word. */
export const MIN_STOP_PAUSE_MS = 300;

/** Silence after a trailing stop or cancel word before it takes effect —
 *  "go", then a beat, works like Enter. Applies once the engine has finalized
 *  the word, which it only does after the speaker paused. */
export const STOP_PAUSE_MS = 500;

/** Same, while the stop word is still an interim guess. Chrome often shows
 *  "I go" mid-word ("I got…") and the next words can take over 500 ms to
 *  arrive, which used to send a half-sentence. */
export const INTERIM_STOP_PAUSE_MS = 1500;

/** Stay-on session: an empty follow-up capture closes after this much silence.
 *  The countdown is held while the worker that got the last message works. */
export const FOLLOW_UP_IDLE_MS = 5 * 60_000;

/** Stay-on session: a quiet reminder cue this often while the mic waits. */
export const REMINDER_INTERVAL_MS = 60_000;

export interface VoiceLanguage { code: string; label: string }

/** The switchable languages, labelled for a chip: the primary subtag in
 *  capitals (`pl-PL` → `PL`), or the full tag when two variants of one
 *  language are listed (`en-US`, `en-GB`). Never empty. */
export function parseLanguages(list: string | undefined): VoiceLanguage[] {
  const codes = (list ?? '').split(',').map(t => t.trim()).filter(Boolean);
  const unique = codes.filter((c, i) => codes.findIndex(x => x.toLowerCase() === c.toLowerCase()) === i);
  const use = unique.length > 0 ? unique : VOICE_DEFAULTS.languages.split(',').map(t => t.trim());
  const primary = (c: string) => c.split('-')[0].toUpperCase();
  return use.map(code => ({
    code,
    label: use.filter(c => primary(c) === primary(code)).length > 1 ? code : primary(code),
  }));
}

/** The engine that actually listens: the macOS one, unless this Mac has no
 *  on-device model for the language and the Chrome fallback is on. `onDevice`
 *  null = not known yet, which keeps the configured engine. */
export function effectiveEngine(cfg: Pick<VoiceInputConfig, 'provider' | 'macFallback'>, onDevice: boolean | null): SpeechEngine {
  return cfg.provider === 'macos' && cfg.macFallback && onDevice === false ? 'webspeech' : cfg.provider;
}

/** Label for a tag that may not be in the list. */
export function languageLabel(code: string, langs: VoiceLanguage[]): string {
  return langs.find(l => l.code.toLowerCase() === code.toLowerCase())?.label ?? code.split('-')[0].toUpperCase();
}

/** defaults < global < per-session override. The single precedence rule — both
 *  the agent hook and the settings UI call this, so the effective value is never
 *  computed twice with different ordering. */
export function resolveVoiceConfig(
  global?: Partial<VoiceInputConfig>,
  override?: Partial<VoiceInputConfig>,
): VoiceInputConfig {
  return { ...VOICE_DEFAULTS, ...global, ...override };
}
