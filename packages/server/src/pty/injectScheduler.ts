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
 * @param readScreen   The rendered screen. With it, Enter waits until the input box
 *                     shows the text, and is pressed again while the text stays there.
 * @param queueKey     Terminal id: texts for one terminal then go one after another,
 *                     so a second one is not pasted behind the first.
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
  queueKey?: string,
): void {
  const run = (done: () => void): void => {
    if (!write(bracketForPty(text, extraEnter))) {
      onWriteFail(text, true);
      done();
      return;
    }
    const enter = (): boolean => {
      if (!isAlive()) { done(); return false; }
      if (write('\r')) return true;
      onWriteFail('\r', false);
      done();
      return false;
    };
    const confirm = (): void => {
      if (readScreen) confirmSubmit(readScreen, write, isAlive, text, done);
      else done();
    };
    const submit = (): void => {
      if (!enter()) return;
      if (!extraEnter) { confirm(); return; }
      setTimeout(() => { if (enter()) confirm(); }, submitMs);
    };
    const firstDelay = computeFirstEnterDelay(text, extraEnter, autoSelectMs);
    setTimeout(() => {
      if (readScreen) whenShown(readScreen, isAlive, text, submit);
      else submit();
    }, firstDelay);
  };
  if (queueKey === undefined) run(() => {});
  else enqueue(queueKey, run);
}

type Job = (done: () => void) => void;
const injectQueues = new Map<string, Job[]>();

function enqueue(key: string, job: Job): void {
  const queue = injectQueues.get(key);
  if (queue) { queue.push(job); return; }
  const jobs = [job];
  injectQueues.set(key, jobs);
  const next = (): void => {
    let finished = false;
    jobs[0](() => {
      if (finished) return;
      finished = true;
      jobs.shift();
      if (jobs.length) next();
      else injectQueues.delete(key);
    });
  };
  next();
}

const SHOWN_POLL_MS = 100;
/** Longest wait for the text to show; after it Enter goes anyway. */
const SHOWN_LIMIT_MS = 60_000;
/** The same when the screen has content but no input box (a menu, another provider). */
const SHOWN_NO_BOX_MS = 1000;

/** Text in the input box of Claude Code or Codex; null when the screen has none. */
function boxText(screen: string | null): string | null {
  return screen ? inputBoxText(screen) ?? codexComposerText(screen) : null;
}

/** Nothing drawn yet: a TUI that is still starting, or too starved to paint. */
const isBlank = (screen: string | null): boolean => screen !== null && screen.trim() === '';

/** Calls `then` once the input box shows `text`, also behind a draft already there.
 *  A loaded machine can take seconds to draw it, and an Enter sent meanwhile is
 *  read as part of the paste. */
function whenShown(readScreen: () => string | null, isAlive: () => boolean, text: string, then: () => void): void {
  const squash = (t: string): string => t.replace(/\s+/g, '');
  const head = squash(text).slice(0, 40);
  let waited = 0;
  let noBox = 0;
  const look = (): void => {
    const screen = readScreen();
    const box = boxText(screen);
    if (box === null && !isBlank(screen)) noBox += SHOWN_POLL_MS;
    const shown = box !== null && (needsResubmit(screen!, text) || squash(box).includes(head));
    if (!isAlive() || shown || screen === null || noBox > SHOWN_NO_BOX_MS || waited >= SHOWN_LIMIT_MS) { then(); return; }
    waited += SHOWN_POLL_MS;
    setTimeout(look, SHOWN_POLL_MS);
  };
  look();
}

const RULE_RE = /^\s*─{8,}/;

/**
 * The text in Claude Code's input box on a rendered screen: the last `❯` line
 * (`>` in the Windows console) and its continuation lines, up to the rule under the
 * box. Null when the screen has no such box (another provider, a menu on screen).
 */
export function inputBoxText(screen: string): string | null {
  const lines = screen.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    // A quoted `> line` in the output or in the text is no caret: skip it.
    if (!/^\s*[❯>]/.test(lines[i]) || i === 0 || !RULE_RE.test(lines[i - 1])) continue;
    const box: string[] = [lines[i].trimStart().slice(1)];
    let closed = false;
    for (let j = i + 1; j < lines.length; j++) {
      if (RULE_RE.test(lines[j])) { closed = true; break; }
      box.push(lines[j]);
    }
    if (!closed) return null;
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

const CONFIRM_POLL_MS = 400;
/** Text still in the box this long after an Enter: press it again. */
const RESEND_MS = 800;
const MAX_RESUBMITS = 5;
const CONFIRM_LIMIT_MS = 60_000;
/** No input box on screen for this long (a menu, another provider): stop looking. */
const NO_BOX_LIMIT_MS = 3000;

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
  done: () => void = () => {},
): void {
  let elapsed = 0;
  let enterAt = 0;
  let resent = 0;
  let gone = 0;
  let noBox = 0;
  const check = (): void => {
    elapsed += CONFIRM_POLL_MS;
    if (!isAlive() || elapsed > CONFIRM_LIMIT_MS) { done(); return; }
    const screen = readScreen();
    if (boxText(screen) === null) {
      if (!isBlank(screen)) noBox += CONFIRM_POLL_MS;
      if (noBox >= NO_BOX_LIMIT_MS) { done(); return; }
    } else if (!needsResubmit(screen!, text)) {
      noBox = 0;
      // Two reads in a row: one can fall in the middle of a redraw.
      if (++gone >= 2) { done(); return; }
    } else {
      noBox = 0;
      gone = 0;
      if (elapsed - enterAt >= RESEND_MS * (resent + 1)) {
        if (resent >= MAX_RESUBMITS) { done(); return; }
        resent++;
        enterAt = elapsed;
        console.log(`[inject] text still in the input box after submit, Enter resent (${resent})`);
        if (!write('\r')) { done(); return; }
      }
    }
    setTimeout(check, CONFIRM_POLL_MS);
  };
  setTimeout(check, CONFIRM_POLL_MS);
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
