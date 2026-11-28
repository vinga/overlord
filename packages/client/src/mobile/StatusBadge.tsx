import React from 'react';
import { STATUS_LABEL, type MobileStatus } from './groupSessions';
import styles from './mobile.module.css';

// Shape as well as colour, so the state reads without telling hues apart.
const GLYPH: Record<MobileStatus, string> = {
  question: '?',
  permission: '!',
  working: '●',
  background: '◷',
  unread: '●',
  idle: '○',
  closed: '◌',
};

/** Label used in front of a detail, where the full one would crowd it out. */
const SHORT_LABEL: Partial<Record<MobileStatus, string>> = {
  background: 'In background',
};

export function StatusBadge({ status, detail }: {
  status: MobileStatus;
  /** What the state is about, e.g. the background command's description. */
  detail?: string;
}) {
  return (
    <span className={`${styles.status} ${styles[`status_${status}`]}`}>
      {/* Working is the one live state: the same glowing violet dot as the
          desktop state bar, pulsing. Opacity and transform only — no repaint. */}
      {status === 'working'
        ? <span className={styles.statusLiveDot} aria-hidden="true" />
        : <span className={styles.statusGlyph} aria-hidden="true">{GLYPH[status]}</span>}
      {detail
        ? <span className={styles.statusDetail}>{SHORT_LABEL[status] ?? STATUS_LABEL[status]}: {detail}</span>
        : STATUS_LABEL[status]}
    </span>
  );
}
