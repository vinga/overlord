/**
 * Close / Archive on a session that is still working asks first: now, or
 * when it finishes (server-side `pendingStop`). One dialog per shell
 * (`StopWhileWorkingDialog`) listens for STOP_REQUEST_EVENT.
 */
export type StopAction = 'close' | 'archive';

export interface StopRequest {
  sessionId: string;
  name?: string;
  action: StopAction;
  /** Runs the action at once (the caller's normal path). */
  now: () => void;
}

export const STOP_REQUEST_EVENT = 'overlord:stop-request';

export function isBusy(state: string | undefined): boolean {
  return state === 'working' || state === 'thinking';
}

/** Ask first if the session is working; else run `now` right away. */
export function requestStop(session: { state?: string } | undefined, req: StopRequest): void {
  if (!session || !isBusy(session.state)) { req.now(); return; }
  window.dispatchEvent(new CustomEvent<StopRequest>(STOP_REQUEST_EVENT, { detail: req }));
}

/** Store (or with null clear) a stop that runs once the session finishes. */
export async function setPendingStop(sessionId: string, action: StopAction | null): Promise<boolean> {
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/pending-stop`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    return res.ok;
  } catch { return false; }
}
