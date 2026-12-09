import React, { useEffect, useState, useRef } from 'react';
import type { WorkerState, SessionReview } from '../../types';
import { languageLabel, type VoiceLanguage } from '../../lib/voiceConfig';
import styles from '../DetailPanel.module.css';

/** Dictation language beside the mic. Two languages: a click switches. More:
 *  a native menu. */
export function VoiceLangChip({ lang, langs, perSession, viaChrome, onChange }: {
  lang: string;
  langs: VoiceLanguage[];
  perSession: boolean;
  viaChrome: boolean;
  onChange: (code: string) => void;
}) {
  const label = languageLabel(lang, langs);
  const title = `Dictation language: ${lang}${perSession ? ' (this session only)' : ''}${viaChrome ? ' — via Chrome: no on-device model on this Mac' : ''}`;
  if (langs.length <= 2) {
    const i = langs.findIndex(l => l.code.toLowerCase() === lang.toLowerCase());
    const next = langs[(i + 1) % langs.length];
    return (
      <button
        className={styles.langChip}
        onClick={() => { if (next && next.code !== lang) onChange(next.code); }}
        onMouseDown={(e) => e.preventDefault()}
        title={`${title} — click for ${next?.code ?? lang}`}
      >{label}</button>
    );
  }
  return (
    <select
      className={styles.langChip}
      value={langs.some(l => l.code === lang) ? lang : ''}
      onChange={(e) => { if (e.target.value) onChange(e.target.value); }}
      title={title}
      aria-label="Dictation language"
    >
      {!langs.some(l => l.code === lang) && <option value="">{label}</option>}
      {langs.map(l => <option key={l.code} value={l.code}>{l.label}</option>)}
    </select>
  );
}

export function isFilePath(s: string): boolean {
  return /^([A-Za-z]:[/\\]|\/[^\s])/.test(s);
}

/**
 * Walk text nodes inside `root` and wrap the first case-insensitive
 * occurrence of `query` in a <span data-search-wrap="1">. Returns the
 * wrapping span, or null if no match was found / match spans multiple
 * text nodes. The wrap is temporary — caller is responsible for unwrapping.
 */
export function highlightMatchingText(root: HTMLElement, query: string): HTMLElement | null {
  if (!query) return null;
  const q = query.toLowerCase();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      // Skip script/style and empty text
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE') return NodeFilter.FILTER_REJECT;
      return node.nodeValue && node.nodeValue.length > 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const text = node.nodeValue ?? '';
    const idx = text.toLowerCase().indexOf(q);
    if (idx < 0) continue;
    const range = document.createRange();
    range.setStart(node, idx);
    range.setEnd(node, idx + query.length);
    const span = document.createElement('span');
    span.dataset.searchWrap = '1';
    try {
      range.surroundContents(span);
    } catch {
      return null;
    }
    return span;
  }
  return null;
}


export function trimPath(fullPath: string, cwd?: string): string {
  if (!cwd) return fullPath;
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/$/, '');
  const normFull = norm(fullPath);
  const normCwd = norm(cwd);
  if (normFull.startsWith(normCwd + '/')) {
    return normFull.slice(normCwd.length + 1);
  }
  return fullPath;
}

export const STATE_COLORS: Record<WorkerState, string> = {
  working: '#a78bfa',   // purple — actively running
  thinking: '#a78bfa',  // purple — processing
  waiting: '#f59e0b',   // amber — waiting for user input
  closed: '#374151',    // dark gray — not active
};

export function formatDuration(startedAt: number): string {
  const totalSeconds = Math.floor((Date.now() - startedAt) / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const parts: string[] = [];
  if (h > 0) parts.push(`${h}h`);
  if (m > 0 || h > 0) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(' ');
}

export function formatStartedAt(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function formatRelativeTime(isoTimestamp: string): string {
  try {
    const diffMs = Date.now() - new Date(isoTimestamp).getTime();
    const diffSec = Math.floor(diffMs / 1000);
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHour = Math.floor(diffMin / 60);
    return `${diffHour}h ago`;
  } catch {
    return isoTimestamp;
  }
}

export function useElapsedSeconds(isoTimestamp: string | undefined): number {
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    const id = setInterval(() => setTick(t => t + 1), 1000);
    return () => clearInterval(id);
  }, []);
  if (!isoTimestamp) return 0;
  return Math.floor((Date.now() - new Date(isoTimestamp).getTime()) / 1000);
}

export function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `${h}h ${rm}m` : `${h}h`;
}

export function PermissionPrompt({ sessionId, promptText, isLimitPrompt, styles }: {
  sessionId: string;
  promptText?: string;
  isLimitPrompt?: boolean;
  styles: Record<string, string>;
}) {
  const [responding, setResponding] = React.useState(false);
  const [error, setError] = React.useState(false);

  const respond = async (text: string) => {
    setResponding(true);
    setError(false);
    try {
      const response = await fetch(`/api/sessions/${sessionId}/inject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (!response.ok) {
        console.error(`Permission respond failed: ${response.status} ${response.statusText}`);
        setError(true);
        setTimeout(() => setError(false), 3000);
      }
    } finally {
      setResponding(false);
    }
  };

  // Keyboard shortcuts: 1/2/3 for permission options, Enter/x for limit prompt
  React.useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (responding) return;
      // Don't fire if user is typing in an input/textarea
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (isLimitPrompt) {
        if (e.key === 'Enter') { e.preventDefault(); void respond('\r'); }
        else if (e.key === 'x' || e.key === 'X') { e.preventDefault(); void respond('\x03'); }
      } else {
        if (e.key === '1') { e.preventDefault(); void respond('\r'); }
        else if (e.key === '2') { e.preventDefault(); void respond('\x1b[B\r'); }
        else if (e.key === '3') { e.preventDefault(); void respond('\x1b'); }
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [responding, isLimitPrompt, sessionId]);

  return (
    <div className={styles.permissionPrompt}>
      {promptText && (
        <pre className={styles.permissionPromptText}>{promptText}</pre>
      )}
      <div className={styles.permissionPromptActions}>
        {isLimitPrompt ? (
          <>
            <button
              className={`${styles.permissionBtn} ${styles.permissionBtnYes}`}
              onClick={() => void respond('\r')}
              disabled={responding}
            >
              {error ? 'Failed' : 'Continue'}
            </button>
            <button
              className={`${styles.permissionBtn} ${styles.permissionBtnNo}`}
              onClick={() => void respond('\x03')}
              disabled={responding}
            >
              Exit
            </button>
          </>
        ) : (
          <>
            <button
              className={`${styles.permissionBtn} ${styles.permissionBtnYes}`}
              onClick={() => void respond('\r')}
              disabled={responding}
            >
              {error ? 'Failed' : '1. Yes'}
            </button>
            <button
              className={`${styles.permissionBtn} ${styles.permissionBtnAlways}`}
              onClick={() => void respond('\x1b[B\r')}
              disabled={responding}
            >
              2. Yes, allow this session
            </button>
            <button
              className={`${styles.permissionBtn} ${styles.permissionBtnNo}`}
              onClick={() => void respond('\x1b')}
              disabled={responding}
            >
              3. No
            </button>
          </>
        )}
      </div>
    </div>
  );
}

export function TaskHistory({ summaries, styles }: { summaries: Array<{ summary: string; completedAt: string }>; styles: Record<string, string> }) {
  const [expanded, setExpanded] = React.useState(false);
  const latest = summaries[summaries.length - 1];
  const prior = summaries.slice(0, -1).reverse();
  return (
    <div className={styles.taskHistory}>
      <div className={styles.taskHistoryLatest}>
        <span className={styles.taskHistoryText}>{latest.summary}</span>
        {prior.length > 0 && (
          <button className={styles.taskHistoryToggle} onClick={() => setExpanded(e => !e)}>
            {expanded ? 'hide history' : `+${prior.length} prior`}
          </button>
        )}
      </div>
      {expanded && (
        <div className={styles.taskHistoryList}>
          {prior.map((s, i) => (
            <div key={i} className={styles.taskHistoryItem}>
              <span className={styles.taskHistoryItemDot}>·</span>
              <span className={styles.taskHistoryItemText}>{s.summary}</span>
              <span className={styles.taskHistoryItemTime}>{new Date(s.completedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export interface StateBadgeProps {
  state: WorkerState;
  activeSubagentCount?: number;
  review?: SessionReview;
  /** Absent ⇒ the badge is read-only (archived session). */
  onSetReview?: (review: SessionReview | null) => void;
}

/** Minimum spin time. The POST only invalidates caches — it returns in a few
 *  ms, long before the refetched chips arrive, so an honest "in flight" spinner
 *  would flicker and read as "nothing happened". */
export const META_REFRESH_SPIN_MS = 1200;

/** "Check now" for the ticket + PR chips: server-side metadata is TTL cached
 *  (1h/5m Jira, 15m open PRs), so a status that moved on the board can lag.
 *  Refreshes both sets at once — it sits in whichever field label comes first. */
export function MetaRefreshButton({ sessionId, styles }: { sessionId: string; styles: Record<string, string> }) {
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const refresh = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (busy) return;
    setBusy(true);
    void fetch(`/api/sessions/${encodeURIComponent(sessionId)}/refresh-meta`, { method: 'POST' })
      .catch((err) => console.warn('[meta-refresh] failed', err))
      .finally(() => {
        timer.current = setTimeout(() => { timer.current = null; setBusy(false); }, META_REFRESH_SPIN_MS);
      });
  };

  return (
    <button
      type="button"
      className={`${styles.metaRefresh} ${busy ? styles.metaRefreshBusy : ''}`}
      onClick={refresh}
      disabled={busy}
      title="Refresh ticket & PR statuses"
      aria-label="Refresh ticket and PR statuses"
    >
      <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M8 3a5 5 0 1 0 4.546 2.914.75.75 0 1 1 1.364-.628A6.5 6.5 0 1 1 8 1.5V.42a.25.25 0 0 1 .4-.2l2.1 1.58a.25.25 0 0 1 0 .4L8.4 3.78a.25.25 0 0 1-.4-.2V3Z" />
      </svg>
    </button>
  );
}

/**
 * The state pill, doubling as the review menu.
 *
 * 'read' is a waiting-only silencer, so the menu exists only while waiting.
 */
export function StateBadge({ state, activeSubagentCount, review, onSetReview }: StateBadgeProps) {
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [menuOpen]);

  const isReadWaiting = state === 'waiting' && review === 'read';
  // Same language as the room list's status dots: violet = working, green =
  // waiting and not read yet (ready for you), amber ring = waiting and read.
  // Tinted chip (like the assistant pill): colour for text, faint fill, border.
  const rgb = isReadWaiting ? '245, 158, 11'
    : state === 'working' || state === 'thinking' ? '167, 139, 250'
    : state === 'waiting' ? '74, 222, 128'
    : '107, 114, 128';
  const badgeStyle: React.CSSProperties = {
    color: `rgb(${rgb})`,
    background: isReadWaiting ? 'transparent' : `rgba(${rgb}, 0.14)`,
    borderColor: `rgba(${rgb}, ${isReadWaiting ? 0.7 : 0.4})`,
  };
  const label = isReadWaiting ? 'read' : state;

  const canReview = state === 'waiting' && !!onSetReview;

  const commit = (next: SessionReview | null) => {
    onSetReview?.(next);
    setMenuOpen(false);
  };

  return (
    <>
      <div style={{ position: 'relative', display: 'inline-block' }}>
        <span
          className={styles.stateBadge}
          style={{ ...badgeStyle, cursor: canReview ? 'pointer' : undefined }}
          onClick={canReview ? () => setMenuOpen(v => !v) : undefined}
        >
          {label}
        </span>
        {menuOpen && canReview && (
          <div className={styles.badgeReviewMenu} onMouseDown={e => e.stopPropagation()}>
            <button
              className={styles.badgeReviewBtn}
              onClick={() => commit(review === 'read' ? null : 'read')}
            >
              {review === 'read' ? '↺ Un-read' : '✓ Read'}
            </button>
          </div>
        )}
      </div>
      {activeSubagentCount != null && activeSubagentCount > 0 && (
        <span className={styles.delegateBadge}>↗ {activeSubagentCount}</span>
      )}
    </>
  );
}
