/** Ask the server to generate a title / summary aside (hidden `claude -p`);
 *  the result lands in the session via the snapshot. */
export function startSideTask(sessionId: string, kind: 'title' | 'summary'): void {
  void fetch(`/api/sessions/${encodeURIComponent(sessionId)}/side-task`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind }),
  }).then(async r => {
    if (!r.ok) console.warn('side task refused', r.status, await r.text().catch(() => ''));
  }).catch(err => console.warn('side task failed', err));
}
