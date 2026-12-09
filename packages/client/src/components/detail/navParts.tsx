import React from 'react';
import styles from '../DetailPanel.module.css';
import { type StickyUserMessage } from '../../hooks/useStickyUserMessage';
import { type StickyNavMode } from '../../lib/questions';

export type JumpBtnInfo = { label: string; depth: number } | null;

export interface ScrollJumpNavProps {
  up: JumpBtnInfo;
  down: JumpBtnInfo;
  onUp: () => void;
  onDown: () => void;
  styles: Record<string, string>;
}

export function ScrollJumpNav({ up, down, onUp, onDown, styles }: ScrollJumpNavProps) {
  const visible = up !== null || down !== null;
  return (
    <div
      className={`${styles.scrollJumpNav} ${visible ? styles.scrollJumpNavVisible : ''}`}
      aria-hidden={!visible}
    >
      <button
        type="button"
        className={styles.scrollJumpBtn}
        onClick={onUp}
        disabled={up === null}
        title={up?.label ?? ''}
        aria-label={up?.label ?? 'Scroll up'}
        tabIndex={visible && up ? 0 : -1}
      >
        <span className={styles.scrollJumpBtnArrow} aria-hidden="true">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
            <path d="M3 7.5L6 4.5L9 7.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
        <span className={styles.scrollJumpBtnDots} aria-hidden="true">
          {up ? Array.from({ length: up.depth }).map((_, i) => (
            <span key={i} className={styles.scrollJumpBtnDot} />
          )) : null}
        </span>
      </button>
      <button
        type="button"
        className={styles.scrollJumpBtn}
        onClick={onDown}
        disabled={down === null}
        title={down?.label ?? ''}
        aria-label={down?.label ?? 'Scroll down'}
        tabIndex={visible && down ? 0 : -1}
      >
        <span className={styles.scrollJumpBtnArrow} aria-hidden="true">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
            <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
        <span className={styles.scrollJumpBtnDots} aria-hidden="true">
          {down ? Array.from({ length: down.depth }).map((_, i) => (
            <span key={i} className={styles.scrollJumpBtnDot} />
          )) : null}
        </span>
      </button>
    </div>
  );
}

export interface StickyUserHeaderProps {
  sticky: StickyUserMessage | null;
  /** Matches the feed's own role label — "you" in a session, "parent" in a subagent feed. */
  label: string;
  onPrev: () => void;
  onNext: () => void;
  styles: Record<string, string>;
  /** Session feed only: ↑/↓ walk every message, or only questions + starred. */
  navMode?: StickyNavMode;
  onToggleNavMode?: () => void;
}

/** One-line pin of the user message governing the visible stretch of the feed.
 *  Renders nothing while that message is still on screen. The arrows walk the
 *  feed message by message: up lands on the pinned one, down on the one after. */
export function StickyUserHeader({ sticky, label, onPrev, onNext, styles, navMode, onToggleNavMode }: StickyUserHeaderProps) {
  if (!sticky) return null;
  const hasNext = sticky.hasNext;
  const questionsOnly = navMode === 'questions';
  return (
    <div className={styles.stickyUserHeader}>
      <button
        type="button"
        className={styles.stickyUserHeaderMain}
        onClick={onPrev}
        title={`${sticky.text}\n\nClick to scroll back to this message`}
      >
        <span className={styles.stickyUserHeaderLabel}>{label}</span>
        <span className={styles.stickyUserHeaderText}>{sticky.text}</span>
      </button>
      <span className={styles.stickyUserHeaderNav}>
        {onToggleNavMode && (
          <button
            type="button"
            className={`${styles.stickyUserHeaderNavBtn} ${styles.stickyNavModeBtn}`}
            onClick={onToggleNavMode}
            aria-pressed={questionsOnly}
            title={questionsOnly ? 'Arrows: questions and starred only — click for every message' : 'Arrows: every message — click for questions and starred only'}
            aria-label="Arrows walk questions only"
          >?</button>
        )}
        <button
          type="button"
          className={styles.stickyUserHeaderNavBtn}
          onClick={onPrev}
          title={questionsOnly ? 'Previous question' : 'Previous message'}
          aria-label="Scroll to previous message"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
            <path d="M3 7.5L6 4.5L9 7.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <button
          type="button"
          className={styles.stickyUserHeaderNavBtn}
          onClick={onNext}
          disabled={!hasNext}
          title={hasNext ? (questionsOnly ? 'Next question' : 'Next message') : (questionsOnly ? 'No later question' : 'No later message')}
          aria-label="Scroll to next message"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
            <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </span>
    </div>
  );
}
