import type { StateManager } from '../session/stateManager.js';
import type { PtyManager } from '../pty/ptyManager.js';
import { killProcessTree } from '../pty/processTree.js';

export interface CloseSessionDeps {
  stateManager: StateManager;
  ptyManager: PtyManager;
  ovrToPty: Map<string, string>;
  ptyToOvr: Map<string, string>;
}

/**
 * Close terminates the process; it does NOT delete anything. The
 * OverlordSession record, transcript and history all survive, so the card
 * stays in the office and can be resumed on demand.
 *
 * Killing here is what keeps auto-resume honest: the live-at-shutdown capture
 * is built from ovrToPty (index.ts buildLivePtyEntries), so a close that left
 * the PTY running was re-spawned on the next restart.
 *
 * Returns the ovrId and the PTY it killed, if any.
 */
export function closeSessionNow(deps: CloseSessionDeps, sessionId: string): { ovrId: string; ptyId?: string } {
  const session = deps.stateManager.getSession(sessionId);
  const ovrId = session?.overlordId ?? sessionId;
  const ptyId = deps.ovrToPty.get(ovrId);
  if (ptyId) {
    deps.ptyManager.kill(ptyId);           // kills the whole subtree (MCP servers included)
    deps.ptyToOvr.delete(ptyId);
    deps.ovrToPty.delete(ovrId);
  } else if (session?.pid) {
    // Bridge / externally-launched session: no PTY of ours, kill the
    // Claude process directly.
    killProcessTree(session.pid);
  }
  deps.stateManager.markClosed(sessionId);
  return { ovrId, ...(ptyId ? { ptyId } : {}) };
}
