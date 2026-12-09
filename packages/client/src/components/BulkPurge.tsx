import { useState } from 'react';
import { PURGE_DAY_OPTIONS } from '../lib/olderThan';
import { runBatch } from '../lib/runBatch';
import styles from './BulkPurge.module.css';

interface BulkPurgeProps {
  /** Ids older than `days`, already selected by the caller. */
  ids: string[];
  days: number;
  onDaysChange: (days: number) => void;
  /** Singular and plural, e.g. ['plan', 'plans']. */
  noun: [string, string];
  /** What "old" means here, e.g. 'not updated' / 'not opened'. */
  staleVerb: string;
  /** DELETE endpoint for one id. */
  deleteUrl: (id: string) => string;
  onDone?: () => void;
}

/**
 * "Older than [N days] · Delete K" with a two-step confirm. Permanent, so it
 * always asks, and it deletes exactly the ids counted when Delete was pressed.
 */
export function BulkPurge({ ids, days, onDaysChange, noun, staleVerb, deleteUrl, onDone }: BulkPurgeProps) {
  // Frozen at the first click: the confirm count and the deleted set cannot drift apart.
  const [pending, setPending] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (targets: string[]) => {
    setBusy(true);
    const failed = await runBatch(targets, id => fetch(deleteUrl(id), { method: 'DELETE' }), 6);
    setBusy(false);
    setPending(null);
    if (failed > 0) setError(`${failed} of ${targets.length} not deleted`);
    onDone?.();
  };

  const plural = (n: number) => (n === 1 ? noun[0] : noun[1]);

  return (
    <div className={styles.purge}>
      {error && <span className={styles.error}>{error}</span>}
      {pending ? (
        <>
          <span className={styles.question}>
            {busy ? 'Deleting…' : `Delete ${pending.length} ${plural(pending.length)} for good?`}
          </span>
          <button type="button" className={styles.danger} disabled={busy} onClick={() => void run(pending)}>
            Delete
          </button>
          <button type="button" className={styles.btn} disabled={busy} onClick={() => setPending(null)}>
            Cancel
          </button>
        </>
      ) : (
        <>
          <span className={styles.label}>Older than</span>
          <select
            className={styles.select}
            value={days}
            onChange={e => { onDaysChange(Number(e.target.value)); setError(null); }}
            aria-label={`${noun[0]} age`}
          >
            {PURGE_DAY_OPTIONS.map(d => <option key={d} value={d}>{d} days</option>)}
          </select>
          <button
            type="button"
            className={styles.btn}
            disabled={ids.length === 0}
            title={ids.length === 0
              ? `No ${noun[1]} ${staleVerb} for ${days} days`
              : `Delete ${noun[1]} ${staleVerb} for ${days} days`}
            onClick={() => { setError(null); setPending(ids); }}
          >
            Delete {ids.length}
          </button>
        </>
      )}
    </div>
  );
}
