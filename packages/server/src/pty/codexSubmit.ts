import { bracketedPaste, codexComposerText, computeFirstEnterDelay } from './injectScheduler.js';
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

const checks = [800, 1600, 3000, 5000];
const queues = new Map<string, Submission[]>();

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

function start(queue: Submission[]): void {
  const [item] = queue;
  const { ptyId, text } = item;
  if (!item.isAlive()) return stop(queue, 'Terminal changed before delivery.');
  const received = trackCodexReceipt(item.getPath, text);
  const composer = () => codexComposerText(item.readScreen() ?? '');
  const initial = composer();
  const expected = text.replace(/\s+/g, ' ').trim();
  let retries = 0;
  let seen = false;
  let changed = false;

  function pending(): boolean {
    if (queues.get(ptyId) !== queue || queue[0] !== item) return false;
    if (!item.isAlive()) {
      stop(queue, 'Terminal changed. Delivery unconfirmed.');
      return false;
    }
    if (!received()) return true;
    queue.shift();
    if (queue.length) start(queue);
    else queues.delete(ptyId);
    return false;
  }

  // Codex understands explicit paste boundaries even for short messages and @ paths.
  // Never resend the payload, even when the terminal is slow to redraw.
  if (!item.write(bracketedPaste(text))) return stop(queue, 'Could not write to the terminal.');
  setTimeout(() => {
    if (!pending()) return;
    seen = composer() === expected;
    if (!item.write('\r')) return stop(queue, 'Could not send Enter. Check the terminal.');
    check(0);
  }, computeFirstEnterDelay(text, false));

  function check(index: number): void {
    setTimeout(() => {
      if (!pending()) return;
      const screen = item.readScreen() ?? '';
      const box = codexComposerText(screen);
      // An unknown frame is not an acknowledgement. Never submit a partial match,
      // a generic paste placeholder or a draft that changed after we saw ours.
      if (box !== null && box !== expected && (seen || box !== initial)) changed = true;
      if (box === null && seen && /^\s*[•▸]/m.test(screen.slice(screen.lastIndexOf('›') + 1))) changed = true;
      if (box === expected && expected && !changed && initial !== expected && retries < 2) {
        seen = true;
        retries++;
        if (!item.write('\r')) return stop(queue, 'Could not resend Enter. Check the terminal.');
      }
      if (index + 1 < checks.length) check(index + 1);
      else stop(queue, 'Delivery unconfirmed. Check the terminal before sending again.');
    }, checks[index] - (checks[index - 1] ?? 0));
  }
}
