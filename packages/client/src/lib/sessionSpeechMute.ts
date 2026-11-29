/** Mute one session's `say` (on top of the global "mute agents' voice"). */
export function putSpeechMuted(sessionId: string, muted: boolean): Promise<Response> {
  return fetch(`/api/sessions/${encodeURIComponent(sessionId)}/speech-muted`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ muted }),
  });
}

/** A speech feed item was silenced (muted or cut off). Older items have no flag: muted. */
export function speechWasMuted(item: { speechMuted?: boolean }): boolean {
  return item.speechMuted !== false;
}
