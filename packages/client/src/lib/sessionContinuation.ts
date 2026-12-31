import { queueMergeDraft } from './mergeDraft';

export const SESSION_CONTINUED_EVENT = 'overlord:session-continued';

export async function mergeSession(sessionId: string, targetSessionId: string): Promise<void> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/merge`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetSessionId }),
  });
  const data = await response.json() as { sessionId?: string; prompt?: string; error?: string };
  if (!response.ok || !data.sessionId || !data.prompt) throw new Error(data.error ?? 'Could not prepare merge');
  queueMergeDraft(data.sessionId, data.prompt);
  window.dispatchEvent(new CustomEvent(SESSION_CONTINUED_EVENT, { detail: { sessionId: data.sessionId } }));
}

/** `sessionId` continues the work of `sourceSessionId`. The server sends the message, reopening a closed session. */
export async function takeOverSession(sessionId: string, sourceSessionId: string): Promise<void> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/take-over`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceSessionId }),
  });
  // Not JSON: a server that still runs older code has no such route.
  const data = await response.json().catch(() => ({ error: 'The Overlord server needs a restart to support this' })) as { sessionId?: string; error?: string };
  if (!response.ok || !data.sessionId) throw new Error(data.error ?? 'Could not take over the session');
  window.dispatchEvent(new CustomEvent(SESSION_CONTINUED_EVENT, { detail: { sessionId: data.sessionId } }));
}

export async function continueSession(sessionId: string, provider: 'claude' | 'codex' | 'antigravity', claudeAuthMode?: 'subscription' | 'api'): Promise<void> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/continue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, ...(claudeAuthMode ? { claudeAuthMode } : {}) }),
  });
  const data = await response.json() as { sessionId?: string; error?: string };
  if (!response.ok || !data.sessionId) throw new Error(data.error ?? 'Could not continue session');
  window.dispatchEvent(new CustomEvent(SESSION_CONTINUED_EVENT, { detail: { sessionId: data.sessionId } }));
}
