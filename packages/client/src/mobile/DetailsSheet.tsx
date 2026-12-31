import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ago } from './roomActions';
import { PinLevel } from '../components/PinLevel';
import { ViewStack } from '../components/views/ViewStack';
import { useProgressCards } from '../hooks/useProgressCards';
import type { BackgroundProgress, BackgroundTask, RoomAnswerHead, SessionView, SessionWorktree } from '../types';
import styles from './mobile.module.css';

/** What `/api/lite/details` returns — loaded when the sheet opens, never streamed. */
interface Pin {
  id: string;
  url: string;
  title: string;
  kind: 'ticket' | 'pr' | 'branch' | 'link' | 'file' | 'text' | 'todo';
  text?: string;
  done?: boolean;
  owner?: 'user' | 'agent';
  /** Step groups (`ovr todo steps`): read-only, listed as one collapsible row. */
  group?: string;
  groupTitle?: string;
  skipped?: boolean;
  note?: string;
}

interface Details {
  sessionId: string;
  overlordId?: string;
  state: string;
  sessionType: string;
  provider?: string;
  claudeAuthMode?: 'subscription' | 'api';
  model?: string;
  permissionMode?: string;
  startedAt: number;
  lastActivity?: string;
  cwd: string;
  roomName: string;
  inputTokens?: number;
  compactCount?: number;
  ptyAlive?: boolean;
  subagents?: number;
  background?: string;
  gitBranch?: string;
  worktrees?: SessionWorktree[];
  pullRequest?: { number: number; url: string; title: string; state: string; isDraft: boolean };
  pins: Pin[];
  roomPins: Pin[];
  views?: SessionView[];
  roomCwd?: string;
  roomAnswers?: RoomAnswerHead[];
  backgroundTasks?: BackgroundTask[];
  backgroundProgress?: BackgroundProgress[];
}

const PROVIDERS: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', aider: 'Aider', opencode: 'OpenCode', antigravity: 'Antigravity' };
const TYPES: Record<string, string> = {
  embedded: 'Started here', bridge: 'Terminal bridge', plain: 'Own terminal', ide: 'IDE', raw: 'Raw terminal', note: 'Note',
};

function tokens(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k tokens` : `${n} tokens`;
}

function shortPath(p: string): string {
  return p.replace(/^\/Users\/[^/]+/, '~');
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className={styles.detailRow}>
      <span className={styles.detailLabel}>{label}</span>
      <span className={styles.detailValue}>{value}</span>
    </div>
  );
}

function PinLink({ pin }: { pin: Pin }) {
  if (pin.kind === 'text') return <div className={styles.detailPinText}>{pin.text ?? pin.title}</div>;
  // A phone cannot open a file:// path on the computer: show the name only.
  if (pin.kind === 'file') return <div className={styles.detailPinText}>{pin.title}</div>;
  return (
    <a className={styles.detailPin} href={pin.url} target="_blank" rel="noreferrer">
      {pin.title || pin.url}
    </a>
  );
}

export function DetailsSheet({ id, onClose, onSend }: { id: string; onClose: () => void; onSend?: (text: string) => boolean }) {
  const [details, setDetails] = useState<Details | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setFailed(false);
    fetch(`/api/lite/details?id=${encodeURIComponent(id)}`)
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() as Promise<Details>; })
      .then(d => { if (alive) setDetails(d); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [id, attempt]);

  /** Check a TODO off (or back on); the list updates at once. */
  const toggleTodo = (pin: Pin, room: boolean) => {
    if (!details) return;
    const done = !pin.done;
    const key = room ? 'roomPins' : 'pins';
    setDetails({ ...details, [key]: details[key].map(p => (p.id === pin.id ? { ...p, done } : p)) });
    // `room: true` resolves to the room the session is shown in (a moved
    // session's new room), which the session's own folder may not be.
    const target = { overlordId: details.overlordId, sessionId: details.sessionId, ...(room ? { room: true } : {}) };
    void fetch(`/api/pins/${encodeURIComponent(pin.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...target, done, by: 'user' }),
    }).then(r => { if (!r.ok) setAttempt(a => a + 1); }).catch(() => setAttempt(a => a + 1));
  };

  const todos = details ? [
    ...details.pins.filter(p => p.kind === 'todo' && p.group === undefined).map(p => ({ pin: p, room: false })),
    ...details.roomPins.filter(p => p.kind === 'todo').map(p => ({ pin: p, room: true })),
  ] : [];
  const hasSteps = useMemo(() => !!details?.pins.some(p => p.kind === 'todo' && p.group !== undefined), [details?.pins]);
  const views = details?.views;
  // Background commands: running ones and those that just ended.
  const progressMap = useProgressCards(details?.sessionId, details?.backgroundProgress, details?.backgroundTasks);
  const progress = useMemo(() => [...progressMap.values()].filter(c => c.status === 'running' || c.endedAt !== undefined), [progressMap]);
  const hasBackground = progress.some(c => c.status === 'running');
  // Steps tick, views change and commands move while the sheet is open:
  // re-read them. Nothing polls without one of them.
  const hasAnswers = !!details?.roomAnswers?.length;
  const hasCards = hasAnswers || hasSteps || !!views?.length || progress.length > 0;
  const live = hasAnswers || hasSteps || !!views?.length || hasBackground;
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setAttempt(a => a + 1), 5000);
    return () => clearInterval(timer);
  }, [live]);
  const refresh = useCallback(() => setAttempt(a => a + 1), []);
  // A click that sends a prompt closes the sheet: the answer shows in the conversation.
  const sendFromView = useMemo(() => onSend && ((text: string) => { const sent = onSend(text); if (sent) onClose(); return sent; }), [onSend, onClose]);
  const pins = details?.pins.filter(p => p.kind !== 'todo') ?? [];
  const roomPins = details?.roomPins.filter(p => p.kind !== 'todo') ?? [];
  const levelTag = (pin: Pin, room: boolean) => (
    <span className={styles.detailPinLevel}>
      <PinLevel pinId={pin.id} level={room ? 'room' : 'session'} overlordId={details?.overlordId} sessionId={details?.sessionId} onMoved={() => setAttempt(a => a + 1)} />
    </span>
  );

  return (
    <div className={styles.notesSheet} role="dialog" aria-label="Session details">
      <header className={styles.notesHeader}>
        <h2 className={styles.notesTitle}>Details</h2>
        <span className={styles.notesStatus} />
        <button className={`${styles.primaryBtn} ${styles.notesDone}`} onClick={onClose}>Close</button>
      </header>
      <div className={styles.detailsBody}>
        {!details && (failed
          ? (
            <p className={styles.groupNote}>
              Could not load the details.{' '}
              <button className={styles.inlineRetry} onClick={() => setAttempt(a => a + 1)}>Try again</button>
            </p>
          )
          : <p className={styles.groupNote}>Loading…</p>)}
        {details && (
          <>
            <section className={styles.detailSection}>
              <Row label="Agent" value={[PROVIDERS[details.provider ?? 'claude'] ?? details.provider,
                details.claudeAuthMode === 'api' ? 'API key' : null].filter(Boolean).join(' · ')} />
              {details.model && <Row label="Model" value={details.model} />}
              {details.permissionMode && <Row label="Mode" value={details.permissionMode} />}
              <Row label="Type" value={`${TYPES[details.sessionType] ?? details.sessionType}${details.state === 'closed' ? ' · closed' : details.ptyAlive === false ? ' · terminal detached' : ''}`} />
              <Row label="Started" value={ago(new Date(details.startedAt).toISOString())} />
              {details.lastActivity && <Row label="Last activity" value={ago(details.lastActivity)} />}
              {details.inputTokens != null && <Row label="Context" value={`${tokens(details.inputTokens)}${details.compactCount ? ` · compacted ${details.compactCount}×` : ''}`} />}
              {details.subagents ? <Row label="Subagents" value={details.subagents} /> : null}
              {details.background && <Row label="In background" value={details.background} />}
              <Row label="Folder" value={shortPath(details.cwd)} />
            </section>

            {(details.gitBranch || details.pullRequest || details.worktrees?.length) && (
              <section className={styles.detailSection}>
                <h3 className={styles.detailHeading}>{details.roomName}</h3>
                {details.gitBranch && <Row label={details.worktrees?.length ? 'Main folder' : 'Branch'} value={details.gitBranch} />}
                {details.worktrees?.map(w => <Row key={w.path} label="Worktree" value={w.branch ? `${w.name} · ${w.branch}` : w.name} />)}
                {details.pullRequest && (
                  <Row label="Pull request" value={(
                    <a className={styles.detailLink} href={details.pullRequest.url} target="_blank" rel="noreferrer">
                      #{details.pullRequest.number} {details.pullRequest.title}
                      {details.pullRequest.isDraft ? ' (draft)' : ` (${details.pullRequest.state.toLowerCase()})`}
                    </a>
                  )} />
                )}
              </section>
            )}

            {hasCards && (
              <section className={styles.detailSection}>
                <ViewStack views={views} overlordId={details.overlordId} onSend={sendFromView} variant="mobile" headClassName={styles.detailHeading}
                  pins={details.pins} progress={progress} sessionId={details.sessionId}
                  roomAnswers={details.roomAnswers} roomCwd={details.roomCwd} onChanged={refresh} />
              </section>
            )}

            {todos.length > 0 && (
              <section className={styles.detailSection}>
                <h3 className={styles.detailHeading}>To do</h3>
                {todos.map(({ pin, room }) => (
                  <label key={pin.id} className={`${styles.detailTodo} ${pin.done ? styles.detailTodoDone : ''}`}>
                    <input type="checkbox" checked={!!pin.done} onChange={() => toggleTodo(pin, room)} />
                    <span>
                      {pin.text ?? pin.title}
                      {pin.owner === 'agent' && <span className={styles.detailTodoTag}>agent</span>}
                    </span>
                    {levelTag(pin, room)}
                  </label>
                ))}
              </section>
            )}

            {pins.length > 0 && (
              <section className={styles.detailSection}>
                <h3 className={styles.detailHeading}>Pinned</h3>
                {pins.map(p => <div key={p.id} className={styles.detailPinRow}><PinLink pin={p} />{levelTag(p, false)}</div>)}
              </section>
            )}
            {roomPins.length > 0 && (
              <section className={styles.detailSection}>
                <h3 className={styles.detailHeading}>Pinned in {details.roomName}</h3>
                {roomPins.map(p => <div key={p.id} className={styles.detailPinRow}><PinLink pin={p} />{levelTag(p, true)}</div>)}
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
