import type { ContextLayout } from '../hooks/useContextLayout';
import styles from './ContextRail.module.css';

/** A thin rail between the middle and the right context column. `split`:
 *  widen the column over the middle (‹) or hide it (›). `context`: back (›).
 *  `main`: the column is hidden, so the rail sits at the panel's right edge
 *  and brings it back (‹), with a dot when a view waits on the user. */
export function ContextRail({ layout, onChange, attention }: {
  layout: ContextLayout; onChange: (l: ContextLayout) => void; attention?: boolean;
}) {
  return (
    <div className={styles.rail} data-ctx-rail={layout}>
      {layout === 'split' && (
        <>
          <button type="button" className={styles.btn} onClick={() => onChange('context')} title="Widen context — it takes the whole width" aria-label="Widen context">‹</button>
          <button type="button" className={styles.btn} onClick={() => onChange('main')} title="Hide context — the middle takes the whole width" aria-label="Hide context">›</button>
        </>
      )}
      {layout === 'context' && (
        <button type="button" className={styles.btn} onClick={() => onChange('split')} title="Back to split" aria-label="Back to split">›</button>
      )}
      {layout === 'main' && (
        <button type="button" className={styles.btn} onClick={() => onChange('split')} title="Show context"
          aria-label={attention ? 'Show context — a view waits on you' : 'Show context'}>
          ‹{attention && <span className={styles.dot} aria-hidden="true" />}
        </button>
      )}
    </div>
  );
}
