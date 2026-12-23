import type { WorkerState } from '../types.js';

/**
 * "Close / archive when it finishes": the user asked to stop a session that
 * was still working. The request sits on the OverlordSession record
 * (`pendingStop`) and fires once the session is no longer working.
 *
 * `waiting` flickers between tool calls, so the idle state must hold for
 * `PENDING_STOP_HOLD` checks in a row before the stop runs.
 */
export type PendingStopAction = 'close' | 'archive';
export interface PendingStop { action: PendingStopAction; at: number }

export const PENDING_STOP_HOLD = 2;
export const PENDING_STOP_CHECK_MS = 2_000;

export function isPendingStopAction(v: unknown): v is PendingStopAction {
  return v === 'close' || v === 'archive';
}

export type PendingStopStep =
  | { kind: 'drop' }                 // gone or already closed: clear, do nothing
  | { kind: 'wait'; idle: number }   // still working, or idle not long enough
  | { kind: 'fire' };

/** One check of one pending stop. `idle` = consecutive idle checks so far. */
export function stepPendingStop(state: WorkerState | undefined, idle: number, hold = PENDING_STOP_HOLD): PendingStopStep {
  if (!state || state === 'closed') return { kind: 'drop' };
  if (state === 'working' || state === 'thinking') return { kind: 'wait', idle: 0 };
  return idle + 1 >= hold ? { kind: 'fire' } : { kind: 'wait', idle: idle + 1 };
}
