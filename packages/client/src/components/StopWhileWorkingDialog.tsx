import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { STOP_REQUEST_EVENT, setPendingStop, type StopRequest } from '../lib/stopRequest';
import styles from './StopWhileWorkingDialog.module.css';

/** "This session is still working": close / archive now, or when it finishes. */
export function StopWhileWorkingDialog() {
  const [req, setReq] = useState<StopRequest | null>(null);
  const laterRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const onReq = (e: Event) => setReq((e as CustomEvent<StopRequest>).detail ?? null);
    window.addEventListener(STOP_REQUEST_EVENT, onReq);
    return () => window.removeEventListener(STOP_REQUEST_EVENT, onReq);
  }, []);
  useEffect(() => {
    if (!req) return;
    laterRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setReq(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [req]);

  if (!req) return null;
  const verb = req.action === 'close' ? 'Close' : 'Archive';
  const cancel = () => setReq(null);
  return createPortal(
    <div className={styles.backdrop} onMouseDown={cancel}>
      <div className={styles.dialog} role="dialog" aria-label="Session is still working" onMouseDown={e => e.stopPropagation()}>
        <div className={styles.title}>{req.name ? <><b>{req.name}</b> is still working</> : 'This session is still working'}</div>
        <p className={styles.text}>
          {verb} now stops it mid-task. Or let it finish: it {req.action === 'close' ? 'closes' : 'is archived'} as soon as it stops working.
        </p>
        <div className={styles.actions}>
          <button type="button" className={styles.danger} onClick={() => { setReq(null); req.now(); }}>{verb} now</button>
          <button type="button" ref={laterRef} className={styles.primary}
            onClick={() => { setReq(null); void setPendingStop(req.sessionId, req.action); }}>
            {verb} when it finishes
          </button>
          <button type="button" className={styles.ghost} onClick={cancel}>Cancel</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
