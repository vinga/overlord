import { setPendingStop } from '../lib/stopRequest';

/** "Closes when done ✕": a stop asked for while the session was working.
 *  ✕ cancels it. `compact` = a glyph only (sidebar rows). */
export function PendingStopPill({ sessionId, pending, compact = false }: {
  sessionId: string;
  pending?: { action: 'close' | 'archive' };
  compact?: boolean;
}) {
  if (!pending) return null;
  const label = pending.action === 'close' ? 'Closes when done' : 'Archives when done';
  if (compact) {
    return <span className="pendingStopGlyph" title={`${label} — cancel in the session header`} aria-label={label}>⏻</span>;
  }
  return (
    <span className="pendingStopPill" data-pending-stop={pending.action}>
      <span aria-hidden="true">⏻</span> {label}
      <button type="button" className="pendingStopCancel" aria-label={`Cancel: ${label.toLowerCase()}`} title="Cancel — keep the session"
        onClick={(e) => { e.stopPropagation(); void setPendingStop(sessionId, null); }}>✕</button>
    </span>
  );
}
