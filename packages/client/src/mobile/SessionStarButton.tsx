import React, { useEffect, useState } from 'react';
import { putStar } from '../lib/sessionStar';
import styles from './mobile.module.css';

export function SessionStarButton({ sessionId, starred, onConfirmed }: {
  sessionId: string; starred: boolean; onConfirmed?: (id: string, starred: boolean) => void;
}) {
  const [pending, setPending] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => { setPending(null); }, [sessionId, starred]);
  const value = pending ?? starred;
  const toggle = async () => {
    const next = !value;
    setPending(next); setSaving(true); setFailed(false);
    try {
      const response = await putStar(sessionId, next);
      if (!response.ok) throw new Error('Could not save star');
      onConfirmed?.(sessionId, next);
    } catch { setPending(null); setFailed(true); }
    finally { setSaving(false); }
  };
  return <button type="button" className={`${styles.actionStar} ${styles.headerStar} ${value ? styles.actionStarOn : ''}`}
    aria-label={value ? 'Remove star' : 'Star session'} aria-pressed={value} aria-busy={saving || undefined}
    title={failed ? 'Could not save star. Tap to retry.' : value ? 'Remove star' : 'Star session'}
    data-error={failed || undefined} disabled={saving} onClick={() => void toggle()}>
    {value ? '★' : '☆'}
  </button>;
}
