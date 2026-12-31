import { bracketedPaste, codexComposerText } from './injectScheduler.js';
import { trackCodexReceipt } from './codexReceipt.js';

interface Submission {
  ptyId: string;
  text: string;
  write(data: string): boolean;
  isAlive(): boolean;
  readScreen(): string | null;
  getPath(): string | undefined;
  onWarning(reason: string): void;
}

/** How often the screen is read while a message is on its way. */
const POLL_MS = 150;
/** Pause between the whole text showing and Enter. On Windows Codex reads a paste
 *  as single keys, and an Enter too close behind them becomes a new line. */
const SETTLE_MS = 300;
/** A composer that shows something else than our text (a paste placeholder, a
 *  long text scrolled out of view) counts as complete once it stops changing. */
const STALL_MS = 3000;
/** Without a readable screen Enter can only go by time. */
const BLIND_MS = 1000;
/** Text still in the composer this long after an Enter: press it again. */
const RESEND_MS = 1500;
const MAX_RESENDS = 5;
/** Give up after this long without any change in the composer. Not a limit on the
 *  whole message: on a loaded machine Codex read a paste at 3 characters a second. */
const IDLE_LIMIT_MS = 60_000;
const TOTAL_LIMIT_MS = 10 * 60_000;

const queues = new Map<string, Submission[]>();
const squash = (text: string) => text.replace(/\s+/g, '');

/** The paste as Codex can read it. Windows hands it over as single keys, where a
 *  line feed is lost ("a\nb" arrived as "ab") and a return submits; Alt+Enter is
 *  the key that adds a line. */
export function codexPaste(text: string, platform: NodeJS.Platform = process.platform): string {
  return bracketedPaste(platform === 'win32' ? text.replace(/\r\n?|\n/g, '\x1b\r') : text);
}

/** The screen from the composer's `›` down, whitespace removed; null when there is
 *  no composer at the bottom (a reply follows the last `›`, or a frame is missing). */
function composerTail(screen: string | null): string | null {
  if (!screen) return null;
  const lines = screen.split('\n');
  let i = lines.length - 1;
  while (i >= 0 && !lines[i].startsWith('›')) i--;
  if (i < 0 || lines.slice(i + 1).some(line => /^[•▸]/.test(line))) return null;
  return squash(lines.slice(i).join('\n').slice(1));
}

/** True when the composer holds all of `expected` (squashed) and nothing more. The
 *  tail also covers blank lines inside the text, where codexComposerText stops. */
function holdsAll(screen: string | null, tail: string | null, expected: string): boolean {
  if (!tail?.startsWith(expected)) return false;
  const box = codexComposerText(screen ?? '');
  return box === null || expected.startsWith(squash(box));
}

function stop(queue: Submission[], reason: string): void {
  const [active] = queue;
  queues.delete(active.ptyId);
  active.onWarning(reason);
  // The queued items can originate from other clients than the active one.
  for (const waiting of queue.slice(1)) {
    waiting.onWarning('Queued message not sent. Check the terminal before sending again.');
  }
}

/** Direct keyboard input takes ownership of the composer, including pending timers. */
export function cancelCodexSubmit(ptyId: string): void {
  const queue = queues.get(ptyId);
  if (queue) stop(queue, 'Terminal input interrupted delivery confirmation. Check the terminal.');
}

export function scheduleCodexSubmit(item: Submission): void {
  const queue = queues.get(item.ptyId);
  if (queue) {
    queue.push(item);
    return;
  }
  const first = [item];
  queues.set(item.ptyId, first);
  start(first);
}

/**
 * Pastes one message, presses Enter once the composer shows all of it, and hands
 * over to the next one when it has left the composer. Leaving is enough: a busy
 * Codex keeps the message in its own queue and writes it to the transcript only
 * when it takes it up, which can be minutes later.
 */
function start(queue: Submission[]): void {
  const [item] = queue;
  const { ptyId, text } = item;
  if (!item.isAlive()) return stop(queue, 'Terminal changed before delivery.');
  const received = trackCodexReceipt(item.getPath, text);
  const expected = squash(text);
  const head = expected.slice(0, 20);
  const initial = composerTail(item.readScreen());

  let elapsed = 0;
  let last = initial;
  let lastChange = 0;
  let completeSince: number | null = null;
  let enterAt: number | null = null;
  let atEnter: string | null = null;
  let resends = 0;
  let edited = false;
  let goneReads = 0;

  const done = (): void => {
    queue.shift();
    if (queue.length) start(queue);
    else queues.delete(ptyId);
  };
  const enter = (tail: string | null): boolean => {
    enterAt = elapsed;
    atEnter = tail;
    if (item.write('\r')) return true;
    stop(queue, 'Could not send Enter. Check the terminal.');
    return false;
  };

  // Codex understands explicit paste boundaries even for short messages and @ paths.
  // Never resend the payload, even when the terminal is slow to redraw.
  if (!item.write(codexPaste(text))) return stop(queue, 'Could not write to the terminal.');
  setTimeout(tick, POLL_MS);

  function tick(): void {
    if (queues.get(ptyId) !== queue || queue[0] !== item) return;
    if (!item.isAlive()) return stop(queue, 'Terminal changed. Delivery unconfirmed.');
    elapsed += POLL_MS;
    if (received()) return done();
    const screen = item.readScreen();
    const tail = composerTail(screen);
    if (tail !== null && tail !== last) {
      last = tail;
      lastChange = elapsed;
    }
    if (elapsed - lastChange >= IDLE_LIMIT_MS || elapsed >= TOTAL_LIMIT_MS) {
      return stop(queue, 'Delivery unconfirmed. Check the terminal before sending again.');
    }
    const complete = holdsAll(screen, tail, expected);
    if (enterAt === null) {
      completeSince = complete ? completeSince ?? elapsed : null;
      const settled = completeSince !== null && elapsed - completeSince >= SETTLE_MS;
      const stalled = tail !== null && tail !== initial && elapsed - lastChange >= STALL_MS;
      const blind = !screen && elapsed >= BLIND_MS;
      if ((settled || stalled || blind) && !enter(tail)) return;
    } else if (complete) {
      goneReads = 0;
      if (!edited && resends < MAX_RESENDS && elapsed - enterAt >= RESEND_MS) {
        resends++;
        console.log(`[inject:codex] text still in the composer, Enter resent (${resends}) pty=${ptyId.slice(0, 16)}`);
        if (!enter(tail)) return;
      }
    } else if (tail !== null && tail !== atEnter && !tail.includes(head)) {
      // Two reads in a row: one can fall between clearing a line and drawing it.
      if (++goneReads >= 2) return done();
    } else {
      goneReads = 0;
      // Our text with something added: someone's draft now, never submit it.
      if (tail !== null && tail !== atEnter) edited = true;
    }
    setTimeout(tick, POLL_MS);
  }
}
