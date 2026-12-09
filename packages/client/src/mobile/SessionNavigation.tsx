import React, { useMemo } from 'react';
import { STATUS_LABEL, type MobileSessionRow, type MobileStatus } from './groupSessions';
import { swipeDestination } from './useSessionSwipe';
import styles from './mobile.module.css';

const StatusDot = React.memo(function StatusDot({ id, name, status, current, onSelect }: {
  id: string; name: string; status: MobileStatus; current: boolean; onSelect?: (id: string) => void;
}) {
  const label = `${name}: ${STATUS_LABEL[status]}${current ? ', current conversation' : ''}`;
  return <button type="button" className={styles.carouselDotButton} aria-label={label} title={label}
    aria-current={current ? 'page' : undefined} disabled={!onSelect} onClick={() => onSelect?.(id)}>
    <span className={styles.carouselDot} data-status={status} data-current={current || undefined} aria-hidden="true" />
  </button>;
});

/** Compact controls below the composer; the session title stays at the top. */
export function SessionNavigation({ row, starred, onNavigate, onSelect, onBack, onMore, menuOpen }: {
  row: MobileSessionRow | null;
  starred: readonly MobileSessionRow[];
  onNavigate?: (direction: -1 | 1) => void;
  onSelect?: (id: string) => void;
  onBack: () => void;
  onMore?: () => void;
  menuOpen: boolean;
}) {
  const ids = useMemo(() => starred.map(s => s.id), [starred]);
  const current = row?.id ?? null;
  return (
    <nav className={styles.bottomNav} aria-label="Session navigation">
      <button className={styles.bottomBack} onClick={onBack} disabled={!row} aria-label="Back to sessions" title="Sessions" aria-current={!row ? 'page' : undefined}>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="3" width="4" height="4" rx="1" /><path d="M11 5h10" />
          <rect x="3" y="10" width="4" height="4" rx="1" /><path d="M11 12h10" />
          <rect x="3" y="17" width="4" height="4" rx="1" /><path d="M11 19h10" />
        </svg>
      </button>
      <div className={styles.viewArrows}>
        <button className={styles.viewArrow} aria-label="Previous view" disabled={!onNavigate || swipeDestination(ids, current, -1) === undefined} onClick={() => onNavigate?.(-1)}>‹</button>
        <div className={styles.carouselDots} role="group" aria-label="Starred session statuses">
          {starred.map(s => <StatusDot key={s.id} id={s.id} name={s.name} status={s.status} current={s.id === current} onSelect={onSelect} />)}
        </div>
        <button className={styles.viewArrow} aria-label="Next view" disabled={!onNavigate || swipeDestination(ids, current, 1) === undefined} onClick={() => onNavigate?.(1)}>›</button>
      </div>
      {row && onMore
        ? <button className={styles.bottomMore} aria-label="Session actions" aria-expanded={menuOpen} onClick={onMore}>⋯</button>
        : <span className={styles.bottomMore} aria-hidden="true" />}
    </nav>
  );
}
