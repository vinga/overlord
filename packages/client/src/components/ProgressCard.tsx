import React, { useCallback, useEffect, useState } from 'react';
import type { BackgroundProgress, ProgressHistoryEntry, ProgressRow } from '../types';
import { formatElapsed } from '../lib/formatElapsed';
import { useTick } from '../hooks/useTick';
import styles from './ProgressCard.module.css';

interface Props {
  card: BackgroundProgress;
  sessionId: string;
  /** 'inline': full card in the feed. 'docked': in the Background view (or the dock) while
   *  running. 'line': one-line summary (feed spot of a docked card, collapsed dock). */
  variant?: 'inline' | 'docked' | 'line';
  /** 'line' only: shows a small × that hides the card from the dock. */
  onDismiss?: () => void;
}

const STATUS_LABEL: Record<BackgroundProgress['status'], string> = {
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
};

function clock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function rowPct(row: ProgressRow): number | undefined {
  if (row.pct !== undefined) return row.pct;
  if (row.step !== undefined && row.max) return Math.min(100, (row.step / row.max) * 100);
  return undefined;
}

function rowTone(row: ProgressRow, cardStatus: BackgroundProgress['status']): string {
  if (row.final === 'fail') return styles.toneFail;
  if (row.final === 'done') return styles.toneDone;
  if (row.final === 'stopped' || cardStatus === 'stopped') return styles.toneStopped;
  return styles.toneRunning;
}

/** Live card for a `Bash(run_in_background)` command, rendered in the chat feed
 *  under the tool call that launched it. Data comes from the server reading the
 *  command's output file — the agent spends no tokens on it. */
export function ProgressCard({ card, sessionId, variant = 'inline', onDismiss }: Props) {
  const running = card.status === 'running';
  // Elapsed drifts between output lines.
  useTick(running ? 1000 : null);
  const [history, setHistory] = useState<ProgressHistoryEntry[] | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);

  const toggle = useCallback(() => setOpen(o => !o), []);

  // Refetch while open whenever a new line lands, so the history stays live.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    fetch(`/api/sessions/${encodeURIComponent(sessionId)}/progress/${encodeURIComponent(card.toolUseId)}`)
      .then(r => (r.ok ? r.json() : { entries: [] }))
      .then((d: { entries: ProgressHistoryEntry[] }) => { if (!cancelled) setHistory(d.entries); })
      .catch(() => { if (!cancelled) setHistory([]); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, sessionId, card.toolUseId, card.lineCount]);

  const elapsed = card.startedAt
    ? formatElapsed(card.startedAt, card.endedAt ?? Date.now())
    : '';
  // Spelled out, with the start/end clock in the tooltip: a bare "11m" read
  // as time left as easily as time spent.
  const elapsedText = elapsed ? (running ? `${elapsed} elapsed` : `took ${elapsed}`) : '';
  const elapsedTip = card.startedAt
    ? `${running ? 'Running for' : 'Ran for'} ${elapsed} · started ${clock(Date.parse(card.startedAt))}${card.endedAt ? ` · ended ${clock(card.endedAt)}` : ''}`
    : undefined;
  const title = card.rows.length === 1 && card.rows[0].label ? card.rows[0].label : (card.description ?? 'Background command');
  if (variant === 'line') {
    const row = card.rows.find(r => !r.final) ?? card.rows[0];
    const summary = row
      ? [card.rows.length > 1 ? (row.label ?? row.id) : '', row.step !== undefined ? `${row.step}${row.max ? `/${row.max}` : ''}` : '', row.state ?? row.message].filter(Boolean).join(' ')
      : card.lastLine;
    return (
      <div className={`${styles.line} ${styles[card.status]}`} data-progress-card={card.toolUseId}>
        <span className={styles.statusDot} />
        <span className={styles.title} title={card.command ?? card.description}>{title}</span>
        {!running && <span className={styles.statusChip}>{STATUS_LABEL[card.status]}</span>}
        {summary && <span className={styles.lineSummary}>{summary}</span>}
        {elapsedText && <span className={styles.meta} title={elapsedTip}>{elapsedText}</span>}
        {onDismiss && (
          <button type="button" className={styles.dismiss} onClick={onDismiss}
            title="Remove from the list" aria-label="Remove from the list">×</button>
        )}
      </div>
    );
  }

  const lines = history?.filter((e): e is Extract<ProgressHistoryEntry, { t: 'line' }> => e.t === 'line') ?? [];

  return (
    <div className={`${styles.card} ${styles[card.status]} ${variant === 'docked' ? styles.docked : ''}`} data-progress-card={card.toolUseId}>
      <div className={styles.header}>
        <span className={styles.statusDot} />
        <span className={styles.title} title={card.command ?? card.description}>{title}</span>
        <span className={styles.statusChip}>{STATUS_LABEL[card.status]}</span>
        {elapsedText && <span className={styles.meta} title={elapsedTip}>{elapsedText}</span>}
      </div>

      {card.rows.length > 0 && (
        <div className={styles.rows}>
          {card.rows.map(row => {
            const pct = rowPct(row);
            return (
              <div key={row.id} className={`${styles.row} ${rowTone(row, card.status)}`}>
                {(card.rows.length > 1 || !row.label) && (
                  <span className={styles.rowLabel}>{row.label ?? row.id}</span>
                )}
                {row.step !== undefined && (
                  <span className={styles.step}>{row.step}{row.max ? `/${row.max}` : ''}</span>
                )}
                {pct !== undefined && (
                  <span className={styles.bar}><span className={styles.barFill} style={{ width: `${pct}%` }} /></span>
                )}
                {row.state && <span className={styles.state}>{row.state}</span>}
                <span className={styles.message} title={row.message}>{row.message}</span>
              </div>
            );
          })}
        </div>
      )}

      {card.lastLine && (
        <div className={styles.lastLine} title={`Latest output line: ${card.lastLine}`}>{card.lastLine}</div>
      )}
      {card.rows.length === 0 && !card.lastLine && (
        card.command
          // Nothing printed yet: the command itself is the best description.
          ? <div className={styles.lastLine} title={card.command}>$ {card.command.split('\n')[0]}</div>
          : <div className={styles.empty}>{running ? 'No output yet' : 'No output'}</div>
      )}

      {card.lineCount > 0 && (
        <button type="button" className={styles.historyToggle} onClick={toggle}
          title={`${card.lineCount} output ${card.lineCount === 1 ? 'line' : 'lines'} so far${card.lastAt ? `; the newest arrived at ${clock(card.lastAt)}` : ''}`}>
          {open ? 'Hide' : 'Show'} history · {card.lineCount} output {card.lineCount === 1 ? 'line' : 'lines'}
          {card.lastAt ? ` · updated ${clock(card.lastAt)}` : ''}
        </button>
      )}
      {open && (
        <div className={styles.history}>
          {loading && lines.length === 0 && <div className={styles.empty}>Loading…</div>}
          {!loading && lines.length === 0 && <div className={styles.empty}>No saved history</div>}
          {lines.map((e, i) => (
            <div key={i} className={styles.historyLine}>
              <span className={styles.historyTime} title="When this line arrived">{clock(e.at)}</span>
              {e.row ? (
                <span className={styles.historyText}>
                  <span className={styles.historyId}>{e.row.label ?? e.row.id}</span>
                  {e.row.step !== undefined && ` ${e.row.step}${e.row.max ? `/${e.row.max}` : ''}`}
                  {e.row.state && <span className={styles.historyState}> {e.row.state}</span>}
                  {e.row.message && ` — ${e.row.message}`}
                </span>
              ) : (
                <span className={styles.historyText}>{e.text}</span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface DockProps {
  cards: BackgroundProgress[];
  sessionId: string;
}

/** A finished card's inline spot is wherever it was launched — often far up
 *  the feed, and pushed cards (Codex) have none — so the dock keeps a one-line
 *  "finished" entry this long, or the end goes unnoticed. */
const FINISHED_VISIBLE_MS = 10 * 60 * 1000;

/** A running card with no progress rows and nothing printed for this long is a
 *  service (dev server, browser, log tail), not a watch: it keeps one line in
 *  the dock instead of a full card. */
/** Finished cards the user dismissed, as `sessionId:toolUseId`. Module-level so
 *  a dismissal survives the dock remounting on a session switch (not a reload;
 *  the card ages out of the dock after FINISHED_VISIBLE_MS anyway). */
const dismissedFinished = new Set<string>();

const QUIET_AFTER_MS = 5 * 60 * 1000;

function isQuietService(c: BackgroundProgress, now: number): boolean {
  if (c.rows.length > 0) return false;
  const lastMs = c.lastAt ?? (c.startedAt ? Date.parse(c.startedAt) : NaN);
  return Number.isFinite(lastMs) && now - lastMs > QUIET_AFTER_MS;
}

/** Running background commands, pinned between the conversation and the
 *  composer so their progress stays in view while the chat scrolls. Each card
 *  moves back into the feed (inline, at its launch point) once it finishes. */
const DOCK_EXPANDED_KEY = 'overlord.progressDock.expanded';

function readDockExpanded(): boolean {
  try { return localStorage.getItem(DOCK_EXPANDED_KEY) === '1'; } catch { return false; }
}

const cardTitle = (c: BackgroundProgress) => (c.rows.length === 1 && c.rows[0].label ? c.rows[0].label : (c.description ?? 'Background command'));

/** What a session's background list shows right now. */
export interface DockLists {
  allRunning: BackgroundProgress[];
  /** Running and talking: full cards. */
  running: BackgroundProgress[];
  /** Running but quiet for 5+ min: one line each. */
  services: BackgroundProgress[];
  /** Ended within the last 10 min and not dismissed. */
  finished: BackgroundProgress[];
  dismiss: (toolUseIds: string[]) => void;
}

/** Splits a session's cards into the dock's groups and re-checks them every
 *  30 s (finished cards age out, quiet ones become services). */
export function useDockLists(cards: readonly BackgroundProgress[] | undefined, sessionId: string | undefined): DockLists {
  const now = Date.now();
  const [, setDismissTick] = useState(0);
  const dismiss = useCallback((toolUseIds: string[]) => {
    for (const id of toolUseIds) dismissedFinished.add(`${sessionId}:${id}`);
    setDismissTick(t => t + 1);
  }, [sessionId]);
  const list = cards ?? [];
  const allRunning = list.filter(c => c.status === 'running');
  const running = allRunning.filter(c => !isQuietService(c, now));
  const services = allRunning.filter(c => isQuietService(c, now));
  const finished = list.filter(c => c.status !== 'running'
    && c.endedAt !== undefined && now - c.endedAt < FINISHED_VISIBLE_MS
    && !dismissedFinished.has(`${sessionId}:${c.toolUseId}`));
  useTick(finished.length > 0 || allRunning.length > 0 ? 30_000 : null);
  return { allRunning, running, services, finished, dismiss };
}

/** One line for a collapsed list: what runs, or how many ended. */
export function dockSummary({ allRunning, finished }: Pick<DockLists, 'allRunning' | 'finished'>): string {
  if (allRunning.length === 0) return finished.length ? `${finished.length} finished` : '';
  const first = allRunning[0];
  const row = first.rows.find(r => !r.final);
  const step = row?.step !== undefined ? ` ${row.step}${row.max ? `/${row.max}` : ''}` : '';
  // A row's own label is the short name; a command description can run long.
  const name = row?.label ?? cardTitle(first);
  return `${allRunning.length} running · ${name.length > 28 ? `${name.slice(0, 27)}…` : name}${step}`;
}

function ClearAll({ lists }: { lists: DockLists }) {
  return (
    <button type="button" className={styles.clearAll}
      onClick={() => lists.dismiss(lists.finished.map(c => c.toolUseId))}
      title="Remove all finished commands from the list">Clear all</button>
  );
}

interface ListProps {
  lists: DockLists;
  sessionId: string;
  finishedOpen: boolean;
  onToggleFinished: () => void;
  /** No header above the list (a view card): the "Finished" row shows even
   *  with nothing running, and carries "Clear all". */
  standalone?: boolean;
}

/** The background list itself: running cards, quiet services, finished lines. */
export function ProgressList({ lists, sessionId, finishedOpen, onToggleFinished, standalone }: ListProps) {
  const { allRunning, running, services, finished, dismiss } = lists;
  const onlyFinished = allRunning.length === 0;
  return (
    <>
      {running.map(c => (
        <ProgressCard key={c.toolUseId} card={c} sessionId={sessionId} variant="docked" />
      ))}
      {services.length > 0 && <div className={styles.dockGroup}>Long-running · no output for 5+ min</div>}
      {services.map(c => (
        <ProgressCard key={c.toolUseId} card={c} sessionId={sessionId} variant="line" />
      ))}
      {finished.length > 0 && (standalone || !onlyFinished) && (
        <div className={styles.dockGroupRow}>
          <button
            type="button"
            className={`${styles.dockGroup} ${styles.dockGroupToggle}`}
            onClick={onToggleFinished}
            aria-expanded={finishedOpen}
          >
            <span className={styles.dockGroupChevron} data-open={finishedOpen || undefined}>▸</span>
            Finished · {finished.length}
          </button>
          <ClearAll lists={lists} />
        </div>
      )}
      {finishedOpen && finished.map(c => (
        <ProgressCard key={c.toolUseId} card={c} sessionId={sessionId} variant="line"
          onDismiss={() => dismiss([c.toolUseId])} />
      ))}
    </>
  );
}

/** The dock above the composer. Only where the session has no context column
 *  (presenting, the legacy grid): there the same list is the "Background" view. */
export function ProgressDock({ cards, sessionId }: DockProps) {
  // One line by default: the header names what runs; the cards come on Expand.
  const [collapsed, setCollapsedState] = useState(() => !readDockExpanded());
  const setCollapsed = useCallback((fn: (c: boolean) => boolean) => {
    setCollapsedState(c => {
      const next = fn(c);
      try { localStorage.setItem(DOCK_EXPANDED_KEY, next ? '0' : '1'); } catch { /* private mode */ }
      return next;
    });
  }, []);
  // Finished lines are folded by default: one "Finished · N" row is enough.
  const [finishedOpen, setFinishedOpen] = useState(false);
  const lists = useDockLists(cards, sessionId);
  const { allRunning, finished } = lists;
  if (allRunning.length === 0 && finished.length === 0) return null;
  const onlyFinished = allRunning.length === 0;
  // With nothing running the dock header itself folds the finished lines.
  const headerCollapsed = onlyFinished ? !finishedOpen : collapsed;
  return (
    <div className={styles.dock}>
      <div className={styles.dockHeaderRow}>
        <button
          type="button"
          className={styles.dockHeader}
          onClick={() => (onlyFinished ? setFinishedOpen(o => !o) : setCollapsed(c => !c))}
        >
          <span className={styles.dockTitle}>{onlyFinished ? 'Background finished' : 'Running in background'}</span>
          <span className={styles.dockCount}>{onlyFinished ? finished.length : allRunning.length}</span>
          {headerCollapsed && (
            <span className={styles.dockSummary}>
              {(onlyFinished ? finished : allRunning).map(cardTitle).join(' · ')}
            </span>
          )}
          <span className={styles.dockToggle}>{headerCollapsed ? 'Expand' : 'Collapse'}</span>
        </button>
        {onlyFinished && <ClearAll lists={lists} />}
      </div>
      {!(collapsed && !onlyFinished) && <div className={styles.dockBody}>
        <ProgressList lists={lists} sessionId={sessionId} finishedOpen={finishedOpen} onToggleFinished={() => setFinishedOpen(o => !o)} />
      </div>}
    </div>
  );
}
