import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseAutoTitleWords } from './titleRules.js';
import { mergeLazyMcp, sanitizeLazyMcp, type LazyMcpStored } from '../pty/lazyMcpConfig.js';

/** Hands-free voice control. Two configurable words drive the whole flow: the
 *  start word opens capture, the stop word commits. Nothing commits on silence —
 *  the only automatic transition is `maxUtteranceMs`, and it discards. */
export type VoiceActivation = 'push' | 'wake';

/** Read-aloud engine: Chrome's speechSynthesis, or Kokoro running locally in the browser. */
export type TtsEngine = 'chrome' | 'kokoro';

/** Speech-to-text engine. */
export type SpeechEngine = 'webspeech' | 'macos';

export interface VoiceInputConfig {
  /** Master switch. When false nothing is mounted client-side: no `getUserMedia`,
   *  no mic permission prompt, no HUD pill. */
  enabled: boolean;
  /** Speech engine. 'webspeech': Chrome Web Speech API (audio goes to Google).
   *  'macos': on-device Apple recognition via packages/speech-mac. */
  provider: SpeechEngine;
  /** How capture opens. 'push': a shortcut or the composer mic button starts
   *  and sends; recognition runs only while dictating. 'wake': always listening
   *  for the start word. */
  activation: VoiceActivation;
  /** BCP-47 tag handed to the recognizer, e.g. 'en-US', 'pl-PL'. */
  lang: string;
  /** Languages the mic can be switched between (laptop chip, phone buttons):
   *  comma-separated BCP-47 tags. */
  languages: string;
  /** macOS engine only: recognize a language with no on-device model on this
   *  Mac through Chrome instead of failing. */
  macFallback: boolean;
  /** Opens capture. Nothing leaves the client until this matches. */
  startWord: string;
  /** Commits the utterance. Honoured only utterance-final and only after a
   *  >=300ms pause, so "overlord go ahead and fix it" does not commit on "go". */
  stopWord: string;
  /** Discards the utterance and closes capture. */
  cancelWord: string;
  /** Capture is discarded after this long without a stop word. Never commits. */
  maxUtteranceMs: number;
  /** Fuzzy-match confidence floor for spoken worker names. Below it, the target
   *  is refused rather than guessed. */
  nameMatchFloor: number;
  /** Quiet beeps when capture opens, sends, or is thrown away. */
  soundCues: boolean;
  /** Read a worker's reply aloud (browser speech synthesis) when it answers a
   *  prompt that was sent by voice. */
  speakReplies: boolean;
  /** After a reply is read aloud, open a push-to-talk capture automatically. */
  listenAfterReply: boolean;
  /** Push-to-talk: after a send, reopen capture for the next message. */
  stayOnAfterSend: boolean;
  /** Engine for reading replies aloud. */
  ttsEngine: TtsEngine;
  /** Kokoro voice id, e.g. `af_heart`. */
  kokoroVoice: string;
}

export const VOICE_DEFAULTS: VoiceInputConfig = {
  enabled: true,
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
  maxUtteranceMs: 30000,
  nameMatchFloor: 0.72,
  soundCues: true,
  speakReplies: false,
  listenAfterReply: false,
  stayOnAfterSend: false,
  ttsEngine: 'chrome',
  kokoroVoice: 'af_heart',
};

export interface GlobalSettings {
  disableBackgroundLLM: boolean;
  /** When true, sessions with a live PTY at server shutdown are respawned
   *  (`claude --resume`) on the first WS client connection after restart. */
  autoResumeOnRestart: boolean;
  /** Sessions' terminals live in the PTY host (ptyd), so a server restart
   *  leaves them running. Read at server start. Absent ⇒ off. */
  persistentPtys?: boolean;
  /** Share CLAUDE.md and .claude/skills with Codex and Antigravity
   *  (session/sharedAgentConfig.ts). Absent ⇒ on. */
  sharedAgentConfig?: boolean;
  /** Show sessions that run in a git worktree in the room of the repo's main
   *  folder. Absent ⇒ on. */
  groupWorktrees?: boolean;
  /** When true, the Conversation view pins a one-line header showing the user
   *  message that governs the visible stretch of the feed. Absent in files
   *  written before the setting existed — every read site treats that as true. */
  showStickyUserMessage: boolean;
  /** When true, each room tab chip lists the room's open sessions as clickable
   *  dots. Absent in older files — read sites treat that as true. */
  showRoomTabSessions: boolean;
  /** Agents' voice muted: the `say` shim (bin/say) prints the text and posts it
   *  to the session's conversation instead of speaking. Absent ⇒ off. */
  agentSpeechMuted?: boolean;
  /** Root URL of the JIRA instance, e.g. "https://exampleorg.atlassian.net".
   *  Used to build chip links: `${jiraBaseUrl}/browse/PROJ-123`. */
  jiraBaseUrl?: string;
  /** Comma-separated allowlist of project key prefixes (e.g. "PROJ,PE,API").
   *  When empty, every regex match is kept (after marker / denylist filters). */
  jiraProjects?: string;
  /** Atlassian account email — paired with jiraApiToken for Basic auth.
   *  When set, the server fetches issue summaries for the keys it shows. */
  jiraEmail?: string;
  /** Atlassian API token. Never returned in /api/settings — clients see "***"
   *  when set, "" when unset. PATCHing "***" leaves the value untouched. */
  jiraApiToken?: string;
  /** Hands-free voice control. Stored as a partial — absent keys read as
   *  VOICE_DEFAULTS. PATCHing it merges key-by-key, so the settings UI can send
   *  one field without clearing the rest. */
  voiceInput?: Partial<VoiceInputConfig>;
  /** Lazy MCP shim for Overlord-spawned claude sessions. Stored as a partial —
   *  resolve with resolveLazyMcp(). PATCH merges key by key, per server. */
  lazyMcp?: LazyMcpStored;
  /** Default provider for new sessions (quick spawn, spawn dialog). Absent ⇒ claude. */
  defaultProvider?: DefaultProvider;
  /** Default mode for new claude sessions. Absent ⇒ embedded. Non-claude
   *  providers always spawn embedded — clients enforce that on read. */
  defaultMode?: DefaultMode;
  /** New Overlord-mode sessions take their title from the first words of the
   *  first message. Absent ⇒ off. */
  autoTitle?: boolean;
  /** How many words (1–20). Absent ⇒ 6. */
  autoTitleWords?: number;
  /** Room order, shared by every device that opens the UI. The browser's
   *  localStorage is per origin, so a phone on the tailnet hostname would
   *  otherwise order rooms differently from the laptop. Absent until a
   *  loopback client seeds it. */
  roomsListOrder?: string[];
  /** Session order per room slug, shared the same way. */
  roomSessionOrder?: Record<string, string[]>;
}

const MAX_ORDER_ENTRIES = 500;
const MAX_ORDER_ID_LENGTH = 300;

function sanitizeIdList(input: unknown): string[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of input) {
    if (typeof id !== 'string' || id === '' || id.length > MAX_ORDER_ID_LENGTH || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_ORDER_ENTRIES) break;
  }
  return out;
}

function sanitizeOrderMap(input: unknown): Record<string, string[]> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const out: Record<string, string[]> = {};
  let count = 0;
  for (const [slug, ids] of Object.entries(input as Record<string, unknown>)) {
    if (slug === '' || slug.length > MAX_ORDER_ID_LENGTH || slug === '__proto__') continue;
    const list = sanitizeIdList(ids);
    if (!list) continue;
    out[slug] = list;
    if (++count >= MAX_ORDER_ENTRIES) break;
  }
  return out;
}

export type DefaultProvider = 'claude' | 'codex' | 'opencode' | 'antigravity';
export type DefaultMode = 'embedded' | 'bridge' | 'plain';

const DEFAULTS: GlobalSettings = {
  disableBackgroundLLM: false,
  autoResumeOnRestart: false,
  showStickyUserMessage: true,
  showRoomTabSessions: true,
};

const SETTINGS_DIR = path.join(os.homedir(), '.claude', 'overlord');
const SETTINGS_PATH = path.join(SETTINGS_DIR, 'settings.json');

type Listener = (settings: GlobalSettings, prev: GlobalSettings) => void;

class GlobalSettingsStore {
  private cache: GlobalSettings = { ...DEFAULTS };
  private loaded = false;
  private listeners = new Set<Listener>();

  load(): GlobalSettings {
    try {
      if (fs.existsSync(SETTINGS_PATH)) {
        const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8')) as Partial<GlobalSettings>;
        this.cache = { ...DEFAULTS, ...sanitize(raw) };
      }
    } catch {
      this.cache = { ...DEFAULTS };
    }
    this.loaded = true;
    return this.cache;
  }

  get(): GlobalSettings {
    if (!this.loaded) this.load();
    return this.cache;
  }

  patch(partial: Partial<GlobalSettings>): GlobalSettings {
    if (!this.loaded) this.load();
    const prev = this.cache;
    const clean = sanitize(partial);
    // voiceInput is the one nested field — a shallow spread would replace the
    // whole object and drop every key the caller did not send.
    if (clean.voiceInput) clean.voiceInput = mergeVoice(prev.voiceInput, clean.voiceInput);
    if (clean.lazyMcp) clean.lazyMcp = mergeLazyMcp(prev.lazyMcp, clean.lazyMcp);
    const next: GlobalSettings = { ...prev, ...clean };
    if (shallowEqual(prev, next)) return prev;
    this.cache = next;
    this.persist();
    for (const l of this.listeners) {
      try { l(next, prev); } catch { /* ignore */ }
    }
    return next;
  }

  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private persist(): void {
    try {
      fs.mkdirSync(SETTINGS_DIR, { recursive: true });
      const tmp = `${SETTINGS_PATH}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.cache, null, 2));
      fs.renameSync(tmp, SETTINGS_PATH);
    } catch (err) {
      console.warn('[settings] failed to persist:', (err as Error).message);
    }
  }
}

/** Field-by-field validation of an untrusted settings patch. Exported for tests. */
export function sanitize(input: Partial<GlobalSettings>): Partial<GlobalSettings> {
  const out: Partial<GlobalSettings> = {};
  if (typeof input.disableBackgroundLLM === 'boolean') out.disableBackgroundLLM = input.disableBackgroundLLM;
  if (typeof input.autoResumeOnRestart === 'boolean') out.autoResumeOnRestart = input.autoResumeOnRestart;
  if (typeof input.persistentPtys === 'boolean') out.persistentPtys = input.persistentPtys;
  if (typeof input.sharedAgentConfig === 'boolean') out.sharedAgentConfig = input.sharedAgentConfig;
  if (typeof input.groupWorktrees === 'boolean') out.groupWorktrees = input.groupWorktrees;
  if (typeof input.showStickyUserMessage === 'boolean') out.showStickyUserMessage = input.showStickyUserMessage;
  if (typeof input.showRoomTabSessions === 'boolean') out.showRoomTabSessions = input.showRoomTabSessions;
  if (typeof input.agentSpeechMuted === 'boolean') out.agentSpeechMuted = input.agentSpeechMuted;
  if (typeof input.jiraBaseUrl === 'string') {
    const trimmed = input.jiraBaseUrl.trim().replace(/\/+$/, '');
    if (trimmed === '' || /^https?:\/\//i.test(trimmed)) {
      out.jiraBaseUrl = trimmed;
    }
    // non-http(s) values silently dropped
  }
  if (typeof input.jiraProjects === 'string') {
    out.jiraProjects = input.jiraProjects.trim();
  }
  if (typeof input.jiraEmail === 'string') {
    out.jiraEmail = input.jiraEmail.trim();
  }
  if (typeof input.jiraApiToken === 'string') {
    out.jiraApiToken = input.jiraApiToken.trim();
  }
  if (input.voiceInput && typeof input.voiceInput === 'object') {
    out.voiceInput = sanitizeVoice(input.voiceInput);
  }
  const lazyMcp = sanitizeLazyMcp(input.lazyMcp);
  if (lazyMcp) out.lazyMcp = lazyMcp;
  if (input.defaultProvider === 'claude' || input.defaultProvider === 'codex' || input.defaultProvider === 'opencode' || input.defaultProvider === 'antigravity') {
    out.defaultProvider = input.defaultProvider;
  }
  if (input.defaultMode === 'embedded' || input.defaultMode === 'bridge' || input.defaultMode === 'plain') {
    out.defaultMode = input.defaultMode;
  }
  if (typeof input.autoTitle === 'boolean') out.autoTitle = input.autoTitle;
  const autoTitleWords = parseAutoTitleWords(input.autoTitleWords);
  if (autoTitleWords) out.autoTitleWords = autoTitleWords;
  const roomsListOrder = sanitizeIdList(input.roomsListOrder);
  if (roomsListOrder) out.roomsListOrder = roomsListOrder;
  const roomSessionOrder = sanitizeOrderMap(input.roomSessionOrder);
  if (roomSessionOrder) out.roomSessionOrder = roomSessionOrder;
  return out;
}

const VOICE_WORD_KEYS = ['startWord', 'stopWord', 'cancelWord'] as const;
type VoiceWordKey = typeof VOICE_WORD_KEYS[number];

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/**
 * A spoken-word setting is a comma-separated list of alternatives, so a wake
 * word can be written "overlord, overload, over lord" when the speech engine
 * renders it inconsistently. Each alternative is matched case-insensitively
 * against transcript text, so they are stored lowercased and stripped of
 * punctuation the engine never emits. Capped at 8 to keep matching cheap.
 */
function splitWords(raw: string): string[] {
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const word = part.trim().toLowerCase()
      .replace(/[^\p{L}\p{N}\s'-]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (word !== '' && word.length <= 40) seen.add(word);
    if (seen.size >= 8) break;
  }
  return [...seen];
}

/** Every alternative a word setting offers, for the distinctness check. */
function wordSet(value: string | undefined, fallback: string): Set<string> {
  return new Set(splitWords(value ?? fallback));
}

/** Loose BCP-47: primary subtag plus optional region/script subtags. */
const LANG_TAG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/i;
const MAX_LANGUAGES = 8;

/** Field-by-field validation. Anything invalid is dropped, never coerced into a
 *  surprising value — a dropped key falls back to VOICE_DEFAULTS on read. */
function sanitizeVoice(input: Partial<VoiceInputConfig>): Partial<VoiceInputConfig> {
  const out: Partial<VoiceInputConfig> = {};
  if (typeof input.enabled === 'boolean') out.enabled = input.enabled;
  if (input.provider === 'webspeech' || input.provider === 'macos') out.provider = input.provider;
  if (input.activation === 'push' || input.activation === 'wake') out.activation = input.activation;
  for (const key of ['soundCues', 'speakReplies', 'listenAfterReply', 'stayOnAfterSend', 'macFallback'] as const) {
    if (typeof input[key] === 'boolean') out[key] = input[key];
  }
  if (input.ttsEngine === 'chrome' || input.ttsEngine === 'kokoro') out.ttsEngine = input.ttsEngine;
  if (typeof input.kokoroVoice === 'string' && /^[a-z]{2}_[a-z]+$/.test(input.kokoroVoice)) out.kokoroVoice = input.kokoroVoice;
  if (typeof input.lang === 'string') {
    const lang = input.lang.trim();
    if (LANG_TAG.test(lang)) out.lang = lang;
  }
  if (typeof input.languages === 'string') {
    const seen = new Set<string>();
    const tags = input.languages.split(',').map(t => t.trim())
      .filter(t => LANG_TAG.test(t) && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()))
      .slice(0, MAX_LANGUAGES);
    if (tags.length > 0) out.languages = tags.join(', ');
  }
  for (const key of VOICE_WORD_KEYS) {
    const raw = input[key];
    if (typeof raw !== 'string') continue;
    const list = splitWords(raw);
    if (list.length > 0) out[key] = list.join(', ');
  }
  if (typeof input.maxUtteranceMs === 'number' && Number.isFinite(input.maxUtteranceMs)) {
    out.maxUtteranceMs = Math.round(clamp(input.maxUtteranceMs, 5000, 120000));
  }
  if (typeof input.nameMatchFloor === 'number' && Number.isFinite(input.nameMatchFloor)) {
    out.nameMatchFloor = clamp(input.nameMatchFloor, 0.5, 1);
  }
  return out;
}

/** Validation entry point for an untrusted per-session override. Same rules as
 *  the global settings, so an override can never hold a value the global path
 *  would have rejected. */
export function sanitizeVoiceOverride(raw: Record<string, unknown>): Partial<VoiceInputConfig> {
  return sanitizeVoice(raw as Partial<VoiceInputConfig>);
}

/** True when the three spoken words of an effective config are all different. */
function wordsDistinct(candidate: Partial<VoiceInputConfig>): boolean {
  // Each setting may list several alternatives; no alternative may be shared
  // between two of the three roles, or one utterance would mean two things.
  const sets = VOICE_WORD_KEYS.map(k => wordSet(candidate[k], VOICE_DEFAULTS[k]));
  const all = new Set<string>();
  for (const set of sets) {
    for (const w of set) {
      if (all.has(w)) return false;
      all.add(w);
    }
  }
  return true;
}

/**
 * Merges a sanitized patch over the stored partial, key by key, so the settings
 * UI can PATCH a single field without clearing the rest.
 *
 * The three spoken words must stay distinct. The whole patch is tried first, so
 * a caller may move two words at once — swapping the start and stop words, or
 * setting `startWord: 'go'` while moving the stop word elsewhere, both of which
 * are impossible to express one key at a time. Only if the combined result is
 * still ambiguous does it fall back to applying words individually, skipping
 * any that collide, which always leaves a usable config.
 */
export function mergeVoice(
  prev: Partial<VoiceInputConfig> | undefined,
  incoming: Partial<VoiceInputConfig>,
): Partial<VoiceInputConfig> {
  const base: Partial<VoiceInputConfig> = { ...prev };
  for (const [k, v] of Object.entries(incoming)) {
    if (VOICE_WORD_KEYS.includes(k as VoiceWordKey)) continue;
    (base as Record<string, unknown>)[k] = v;
  }

  const whole: Partial<VoiceInputConfig> = { ...base };
  for (const key of VOICE_WORD_KEYS) {
    const word = incoming[key];
    if (word !== undefined) whole[key] = word;
  }
  if (wordsDistinct(whole)) return whole;

  const merged: Partial<VoiceInputConfig> = { ...base };
  for (const key of VOICE_WORD_KEYS) {
    const word = incoming[key];
    if (word === undefined) continue;
    const attempt: Partial<VoiceInputConfig> = { ...merged, [key]: word };
    if (wordsDistinct(attempt)) merged[key] = word;
  }
  return merged;
}

/** Effective config for a session: defaults < global < per-session override. */
export function resolveVoiceConfig(
  global: Partial<VoiceInputConfig> | undefined,
  override?: Partial<VoiceInputConfig>,
): VoiceInputConfig {
  return { ...VOICE_DEFAULTS, ...global, ...override };
}

function shallowEqual(a: GlobalSettings, b: GlobalSettings): boolean {
  return a.disableBackgroundLLM === b.disableBackgroundLLM
    && a.autoResumeOnRestart === b.autoResumeOnRestart
    && !!a.persistentPtys === !!b.persistentPtys
    && a.sharedAgentConfig === b.sharedAgentConfig
    && a.groupWorktrees === b.groupWorktrees
    && a.showStickyUserMessage === b.showStickyUserMessage
    && a.showRoomTabSessions === b.showRoomTabSessions
    && !!a.agentSpeechMuted === !!b.agentSpeechMuted
    && (a.jiraBaseUrl ?? '') === (b.jiraBaseUrl ?? '')
    && (a.jiraProjects ?? '') === (b.jiraProjects ?? '')
    && (a.jiraEmail ?? '') === (b.jiraEmail ?? '')
    && (a.jiraApiToken ?? '') === (b.jiraApiToken ?? '')
    && a.defaultProvider === b.defaultProvider
    && a.defaultMode === b.defaultMode
    && a.autoTitle === b.autoTitle
    && a.autoTitleWords === b.autoTitleWords
    && voiceEqual(a.voiceInput, b.voiceInput)
    && JSON.stringify(a.lazyMcp ?? {}) === JSON.stringify(b.lazyMcp ?? {})
    // `undefined` and `[]` differ on purpose: absent means "never seeded".
    && JSON.stringify(a.roomsListOrder) === JSON.stringify(b.roomsListOrder)
    && JSON.stringify(a.roomSessionOrder) === JSON.stringify(b.roomSessionOrder);
}

function voiceEqual(a: Partial<VoiceInputConfig> | undefined, b: Partial<VoiceInputConfig> | undefined): boolean {
  const ra = resolveVoiceConfig(a);
  const rb = resolveVoiceConfig(b);
  return (Object.keys(VOICE_DEFAULTS) as (keyof VoiceInputConfig)[]).every(k => ra[k] === rb[k]);
}

export const globalSettingsStore = new GlobalSettingsStore();
