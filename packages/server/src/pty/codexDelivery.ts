import type { Session } from '../types.js';
import type { StateManager } from '../session/stateManager.js';
import type { PtyManager } from './ptyManager.js';
import { cancelCodexSubmit, scheduleCodexSubmit } from './codexSubmit.js';
import { readGridText } from './screenGrid.js';

// xterm answers terminal queries over the same channel as user keystrokes.
// Ignore cursor/device/status replies, color reports and mouse/focus events.
const TERMINAL_REPORTS = /\x1b(?:\[(?:[?>=]?[\d;:]*[Rcn]|\??[\d;]*\$y|<[\d;]+[Mm]|[IO])|\][^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\)/g;

export function interruptCodexDelivery(ptyId: string, data: string): void {
  if (data.replace(TERMINAL_REPORTS, '')) cancelCodexSubmit(ptyId);
}

interface DeliveryContext {
  ptyManager: Pick<PtyManager, 'getPid' | 'has' | 'write'>;
  stateManager: Pick<StateManager, 'getSession'>;
  ovrToPty: ReadonlyMap<string, string>;
}

/** Both chat and watcher notifications use the same queue and terminal identity. */
export function deliverToCodex(
  { ptyManager, stateManager, ovrToPty }: DeliveryContext,
  session: Session,
  ptyId: string,
  text: string,
  notify: (message: object) => void,
): void {
  const { sessionId, overlordId } = session;
  const pid = ptyManager.getPid(ptyId);
  const onWarning = (reason: string) => notify({
    type: 'terminal:error', sessionId: overlordId,
    message: 'Codex · ' + (session.proposedName || overlordId) + ': ' + reason,
  });
  const write = (data: string) => {
    try { return ptyManager.write(ptyId, data); } catch { return false; }
  };
  // An empty composer Enter is a manual keypress, not an outbound prompt.
  if (/^[\x00-\x1f\x7f]+$/.test(text)) {
    interruptCodexDelivery(ptyId, text);
    if (!write(text)) onWarning('Could not send terminal input.');
    return;
  }
  scheduleCodexSubmit({
    ptyId, text, write, onWarning,
    isAlive: () => {
      const current = stateManager.getSession(sessionId);
      return current?.provider === 'codex' && current.overlordId === overlordId
        && current.state !== 'closed' && ovrToPty.get(overlordId) === ptyId
        && ptyManager.has(ptyId) && ptyManager.getPid(ptyId) === pid;
    },
    getPath: () => stateManager.getSession(sessionId)?.transcriptPath,
    readScreen: () => readGridText(ptyId),
  });
}
