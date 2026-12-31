/**
 * Determines whether a message needs the extraEnter three-step sequence.
 * Messages containing '@' have a file reference that requires Claude Code's
 * autocomplete to resolve, so we send text first, wait for autocomplete to
 * render, then send two '\r' presses (select + submit).
 */
export function shouldUseExtraEnter(text: string): boolean {
  return text.includes('@');
}

/**
 * Delay before the first deferred '\r' after the text write.
 *
 * React Ink batches bytes that arrive in one read as a paste event, so
 * `text + '\r'` written atomically loses the submit. We always split the
 * write and delay '\r' so Ink classifies it as a distinct keypress.
 *
 * Plain text: 150 ms floor, +1 ms per char, 600 ms cap — longer pastes
 * need more time for the TUI to finish rendering before submit arrives.
 * extraEnter (@file autocomplete): fixed `autoSelectMs` (default 400 ms)
 * so the autocomplete dropdown has time to render before selection.
 */
export function computeFirstEnterDelay(text: string, extraEnter: boolean, autoSelectMs = 400): number {
  return extraEnter ? autoSelectMs : Math.min(600, Math.max(150, text.length));
}

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

export function bracketedPaste(text: string): string {
  return PASTE_START + text.split(PASTE_END).join('') + PASTE_END;
}
/** Above this many bytes, unbracketed text can straddle a tty read. */
const BRACKET_MIN_BYTES = 512;

/**
 * Wraps multi-line or long text in a bracketed paste for a PTY write.
 *
 * The tty hands the TUI at most ~1 KB per read. Unbracketed, a longer write
 * arrives as several reads, and Claude Code kept only the last one — the
 * "Generate a title" prompt (1.3 KB) reached the agent as its final 260
 * chars. Paste markers make the TUI buffer every read until the end marker.
 * `@file` text (extraEnter) stays unbracketed: autocomplete needs keystrokes.
 */
export function bracketForPty(text: string, extraEnter: boolean): string {
  if (extraEnter) return text;
  if (!text.includes('\n') && Buffer.byteLength(text) <= BRACKET_MIN_BYTES) return text;
  return bracketedPaste(text);
}

/**
 * Injects text into a synchronous-write target (PTY stdin) using the two-step
 * text/\r split that React Ink requires, with a three-step sequence for
 * @file autocomplete messages.
 *
 * extraEnter=false (plain text):
 *   text → [computeFirstEnterDelay] → \r (submit)
 *
 * extraEnter=true (@file autocomplete):
 *   text → [autoSelectMs] → \r (select) → [submitMs] → \r (submit)
 *
 * @param write        Sync write function. Returns true on success, false on failure.
 * @param isAlive      Guard called before each deferred write — skip if target died.
 * @param onWriteFail  Called when a write returns false. `initial` is true if the
 *                     failure was the initial text write (caller may fall back with
 *                     the full text + extraEnter); false if it was a deferred '\r'
 *                     (caller should just deliver Enter).
 * @param text         Text to inject (without trailing '\r').
 * @param extraEnter   Whether to use the three-step autocomplete sequence.
 * @param autoSelectMs Delay before first '\r' when extraEnter=true. Default 400.
 * @param submitMs     Delay before second '\r' when extraEnter=true. Default 300.
 */
export function scheduleInject(
  write: (data: string) => boolean,
  isAlive: () => boolean,
  onWriteFail: (data: string, initial: boolean) => void,
  text: string,
  extraEnter: boolean,
  autoSelectMs = 400,
  submitMs = 300,
  readScreen?: () => string | null,
): void {
  if (!write(bracketForPty(text, extraEnter))) {
    onWriteFail(text, true);
    return;
  }
  const firstDelay = computeFirstEnterDelay(text, extraEnter, autoSelectMs);
  const confirm = (): void => {
    if (readScreen) confirmSubmit(readScreen, write, isAlive, text);
  };
  setTimeout(() => {
    if (!isAlive()) return;
    if (!write('\r')) {
      onWriteFail('\r', false);
      return;
    }
    if (!extraEnter) { confirm(); return; }
    setTimeout(() => {
      if (!isAlive()) return;
      if (!write('\r')) { onWriteFail('\r', false); return; }
      confirm();
    }, submitMs);
  }, firstDelay);
}

const RULE_RE = /^\s*─{8,}/;

/**
 * The text in Claude Code's input box on a rendered screen: the last `❯` line
 * and its continuation lines, up to the rule under the box. Null when the
 * screen has no such box (another provider, a menu on screen).
 */
export function inputBoxText(screen: string): string | null {
  const lines = screen.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trimStart().startsWith('❯')) continue;
    const box: string[] = [lines[i].trimStart().slice(1)];
    let closed = false;
    for (let j = i + 1; j < lines.length; j++) {
      if (RULE_RE.test(lines[j])) { closed = true; break; }
      box.push(lines[j]);
    }
    if (!closed || i === 0 || !RULE_RE.test(lines[i - 1])) return null;
    return box.join(' ').replace(/\s+/g, ' ').trim();
  }
  return null;
}

/**
 * The text in Codex's composer on a rendered screen: the last `›` line and its
 * indented continuation lines. It counts only at the bottom: after it come at
 * most a few status lines (model, cwd, warnings) and no reply (`•`/`▸`) or
 * other prompt (`›`) — a sent message in the history is followed by its reply.
 * Null when there is no such composer.
 */
export function codexComposerText(screen: string): string | null {
  const lines = screen.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trimStart().startsWith('›')) continue;
    const box: string[] = [lines[i].trimStart().slice(1)];
    let j = i + 1;
    while (j < lines.length && /^ {2,}\S/.test(lines[j])) box.push(lines[j++]);
    const rest = lines.slice(j).map(l => l.trim()).filter(Boolean);
    if (rest.length > 4 || rest.some(l => /^[•▸›]/.test(l))) return null;
    return box.join(' ').replace(/\s+/g, ' ').trim();
  }
  return null;
}

/**
 * True when the injected `text` still sits unsent in the input box: shown as
 * the TUI's `[Pasted text …]` placeholder (long or multi-line text), or as its
 * own first characters. Text the user typed there is left alone.
 */
export function needsResubmit(screen: string, text: string): boolean {
  const box = inputBoxText(screen) ?? codexComposerText(screen);
  if (!box) return false;
  if (box.includes('[Pasted text')) return text.includes('\n') || text.length > 200;
  const head = text.replace(/\s+/g, ' ').trim().slice(0, 40);
  return head.length > 0 && box.slice(0, head.length) === head;
}

/** When the screen is read after the submit, in ms; an Enter is resent at most twice. */
export const CONFIRM_SUBMIT_DELAYS = [800, 1600, 3000];
const MAX_RESUBMITS = 2;

/**
 * Checks after an inject's submit that the text really left the input box, and
 * presses Enter again if it did not. A busy TUI sometimes takes the submit as
 * part of the paste, so the message sits in the box until someone presses
 * Enter by hand; the sender should not have to watch for that.
 */
export function confirmSubmit(
  readScreen: () => string | null,
  write: (data: string) => boolean,
  isAlive: () => boolean,
  text: string,
  delays: number[] = CONFIRM_SUBMIT_DELAYS,
): void {
  let resent = 0;
  const check = (k: number): void => {
    if (k >= delays.length || resent >= MAX_RESUBMITS) return;
    setTimeout(() => {
      if (!isAlive()) return;
      const screen = readScreen();
      if (!screen || !needsResubmit(screen, text)) return;
      resent++;
      console.log(`[inject] text still in the input box after submit, Enter resent (${resent})`);
      write('\r');
      check(k + 1);
    }, delays[k] - (k > 0 ? delays[k - 1] : 0));
  };
  check(0);
}

/**
 * Injects text into a bridge session via an async pipe-write function, using
 * the same text/\r split as scheduleInject but awaiting each write.
 *
 * Unlike scheduleInject (sync PTY path), bridge writes are async. If the
 * initial pipe write fails, the fallback is called with the full text so the
 * caller can route via an alternative mechanism (e.g. CGEvent / mac-inject).
 *
 * extraEnter=false (plain text):
 *   text → [computeFirstEnterDelay] → \r (submit)
 *   Special case: if the caller passes a raw control sequence that already
 *   ends with '\r' (e.g. a bare Enter keystroke), it is sent in a single
 *   pipe write to preserve legacy single-shot behavior.
 *
 * extraEnter=true (@file autocomplete):
 *   text → [autoSelectMs] → \r (select) → [submitMs] → \r (submit)
 *
 * @param pipeSend      Async function that writes a string to the bridge pipe.
 *                      Returns true if data was delivered, false otherwise.
 * @param fallback      Called when the initial pipe write fails — receives the
 *                      original text and extraEnter flag so the caller can
 *                      retry via an alternative path.
 * @param enterFallback Called when a deferred '\r' pipe write fails — caller
 *                      can deliver just the Enter.
 * @param text          Text to inject. For plain text, omit the trailing '\r'
 *                      and let the function append it. To send a raw control
 *                      sequence that already ends with '\r' (e.g. bare '\r'),
 *                      pass it as-is — the function will not double-append.
 * @param extraEnter    Whether to use the three-step autocomplete sequence.
 * @param autoSelectMs  Delay before first '\r' when extraEnter=true. Default 400.
 * @param submitMs      Delay before second '\r' when extraEnter=true. Default 300.
 */
export async function scheduleBridgeInject(
  pipeSend: (data: string) => Promise<boolean>,
  fallback: (text: string, extraEnter: boolean) => Promise<void>,
  enterFallback: () => Promise<void>,
  text: string,
  extraEnter: boolean,
  autoSelectMs = 400,
  submitMs = 300,
): Promise<void> {
  // Special case: caller passed a raw control sequence that already ends with \r
  // (e.g. a bare Enter keystroke). Preserve legacy single-shot behavior.
  if (!extraEnter && text.endsWith('\r')) {
    const ok = await pipeSend(text);
    if (!ok) await fallback(text, extraEnter);
    return;
  }

  const ok = await pipeSend(text);
  if (!ok) {
    await fallback(text, extraEnter);
    return;
  }

  await delay(computeFirstEnterDelay(text, extraEnter, autoSelectMs));
  const ok2 = await pipeSend('\r');
  if (!ok2) {
    await enterFallback();
    return;
  }

  if (!extraEnter) return;
  await delay(submitMs);
  const ok3 = await pipeSend('\r');
  if (!ok3) {
    await enterFallback();
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
