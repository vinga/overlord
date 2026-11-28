import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ArchiveEntry, Artifact } from '../types';
import { DEFAULT_PURGE_DAYS, PURGE_DAY_OPTIONS, groupByRoom, roomLabel, selectOldArchives, selectOldPlans } from '../lib/olderThan';
import { runBatch } from '../lib/runBatch';
import styles from './CleanupSettings.module.css';

interface CleanupItem {
  id: string;
  name: string;
  room: string;
}

interface StaleSessionRow {
  sessionId: string;
  name: string;
  cwd: string;
  roomName?: string;
  lastTouchedAt: string;
}

interface ActionProps {
  title: string;
  hint: string;
  /** Verb on the button and in the result: ['Archive', 'Archived']. */
  verb: [string, string];
  noun: [string, string];
  /** Permanent actions are red; a reversible one is neutral. */
  danger: boolean;
  days: number;
  onDaysChange: (days: number) => void;
  /** null while loading. */
  items: CleanupItem[] | null;
  loadError?: string | null;
  request: (id: string) => Promise<Response>;
  concurrency: number;
  onDone: () => void;
}

function CleanupAction({ title, hint, verb, noun, danger, days, onDaysChange, items, loadError, request, concurrency, onDone }: ActionProps) {
  // Frozen at the first click: the previewed list is exactly what gets processed.
  const [pending, setPending] = useState<CleanupItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; failed: boolean } | null>(null);
  const groups = useMemo(() => (pending ? groupByRoom(pending, i => i.room) : []), [pending]);
  // The preview can push its own buttons below the fold — bring them into view.
  const buttonsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (pending) buttonsRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [pending]);

  const plural = (n: number) => (n === 1 ? noun[0] : noun[1]);
  const count = items?.length ?? 0;

  const run = async (targets: CleanupItem[]) => {
    setBusy(true);
    const failed = await runBatch(targets.map(t => t.id), request, concurrency);
    setBusy(false);
    setPending(null);
    const done = targets.length - failed;
    setResult({
      text: failed > 0 ? `${verb[1]} ${done}. ${failed} of ${targets.length} failed.` : `${verb[1]} ${done} ${plural(done)}.`,
      failed: failed > 0,
    });
    onDone();
  };

  return (
    <section className={styles.action}>
      <div className={styles.actionHead}>
        <div className={styles.actionText}>
          <div className={styles.actionTitle}>{title}</div>
          <div className={styles.actionHint}>{hint}</div>
        </div>
        {!pending && (
          <div className={styles.controls}>
            <label className={styles.daysLabel}>
              Older than
              <select
                className={styles.select}
                value={days}
                onChange={e => { onDaysChange(Number(e.target.value)); setResult(null); }}
              >
                {PURGE_DAY_OPTIONS.map(d => <option key={d} value={d}>{d} days</option>)}
              </select>
            </label>
            <button
              type="button"
              className={danger ? styles.dangerBtn : styles.btn}
              disabled={count === 0}
              onClick={() => { setResult(null); setPending(items); }}
            >
              {items === null && !loadError ? 'Loading…' : `${verb[0]} ${count}`}
            </button>
          </div>
        )}
      </div>

      {loadError && <div className={styles.error} role="alert">{loadError}</div>}
      {result && <div className={result.failed ? styles.error : styles.result} role="status">{result.text}</div>}

      {pending && (
        <div className={styles.preview}>
          <div className={styles.previewSummary}>
            {pending.length} {plural(pending.length)} in {groups.length} {groups.length === 1 ? 'room' : 'rooms'}, older than {days} days.
            {danger ? ' This cannot be undone.' : ' You can unarchive them later.'}
          </div>
          <ul className={styles.previewList}>
            {groups.map(group => (
              <li key={group.room} className={styles.previewGroup}>
                <div className={styles.previewRoom}>
                  <span className={styles.previewRoomName}>{group.room}</span>
                  <span className={styles.previewRoomCount}>{group.items.length}</span>
                </div>
                <ul className={styles.previewItems}>
                  {group.items.map(item => <li key={item.id} className={styles.previewItem}>{item.name}</li>)}
                </ul>
              </li>
            ))}
          </ul>
          <div className={styles.previewButtons} ref={buttonsRef}>
            <button type="button" className={danger ? styles.dangerBtn : styles.primaryBtn} disabled={busy} onClick={() => void run(pending)}>
              {busy ? 'Working…' : `${verb[0]} ${pending.length} ${plural(pending.length)}`}
            </button>
            <button type="button" className={styles.btn} disabled={busy} onClick={() => setPending(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

/**
 * Settings → General → Cleanup. Three manual, confirmed actions across every
 * room: archive old closed sessions, delete old archives, delete old plans.
 * Nothing here runs on its own and nothing is stored in settings.
 */
export function CleanupSettings() {
  const [sessionDays, setSessionDays] = useState<number>(DEFAULT_PURGE_DAYS);
  const [archiveDays, setArchiveDays] = useState<number>(DEFAULT_PURGE_DAYS);
  const [planDays, setPlanDays] = useState<number>(DEFAULT_PURGE_DAYS);

  const [stale, setStale] = useState<StaleSessionRow[] | null>(null);
  const [staleError, setStaleError] = useState<string | null>(null);
  const [archives, setArchives] = useState<ArchiveEntry[] | null>(null);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [plans, setPlans] = useState<Artifact[] | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);

  // Age is judged on the server (transcript mtime), so the list follows the chosen window.
  const loadStale = useCallback(() => {
    setStale(null);
    setStaleError(null);
    getJson<{ sessions: StaleSessionRow[] }>(`/api/cleanup/stale-sessions?days=${sessionDays}`)
      .then(body => setStale(body.sessions ?? []))
      .catch(() => { setStale([]); setStaleError('Could not load sessions. Restart the Overlord server and reopen this page.'); });
  }, [sessionDays]);

  const loadArchives = useCallback(() => {
    setArchiveError(null);
    getJson<{ entries: ArchiveEntry[] }>('/api/archive')
      .then(body => setArchives(body.entries ?? []))
      .catch(() => { setArchives([]); setArchiveError('Could not load the archive.'); });
  }, []);

  const loadPlans = useCallback(() => {
    setPlanError(null);
    getJson<{ artifacts: Artifact[] }>('/api/artifacts?kind=plan')
      .then(body => setPlans(body.artifacts ?? []))
      .catch(() => { setPlans([]); setPlanError('Could not load plans.'); });
  }, []);

  useEffect(() => { loadStale(); }, [loadStale]);
  useEffect(() => { loadArchives(); }, [loadArchives]);
  useEffect(() => { loadPlans(); }, [loadPlans]);

  // Archiving finishes in the background; the archive list grows when it does.
  useEffect(() => {
    window.addEventListener('archive:changed', loadArchives);
    return () => window.removeEventListener('archive:changed', loadArchives);
  }, [loadArchives]);

  const sessionItems = useMemo<CleanupItem[] | null>(
    () => stale && stale.map(s => ({ id: s.sessionId, name: s.name, room: s.roomName || roomLabel(s.cwd) })),
    [stale],
  );
  const archiveItems = useMemo<CleanupItem[] | null>(
    () => archives && selectOldArchives(archives, archiveDays).map(e => ({ id: e.sessionId, name: e.name, room: roomLabel(e.cwd) })),
    [archives, archiveDays],
  );
  const planItems = useMemo<CleanupItem[] | null>(
    () => plans && selectOldPlans(plans, planDays).map(p => ({ id: p.artifactId, name: p.title || 'Untitled', room: roomLabel(p.cwd) })),
    [plans, planDays],
  );

  return (
    <div className={styles.cleanup}>
      <p className={styles.intro}>
        These run across every room, only when you press them. Each one shows what it will touch before it does anything.
      </p>
      <CleanupAction
        title="Archive old sessions"
        hint="Closed sessions whose conversation has not changed for this long. Running sessions, live terminals and notes are never touched."
        verb={['Archive', 'Archived']}
        noun={['session', 'sessions']}
        danger={false}
        days={sessionDays}
        onDaysChange={setSessionDays}
        items={sessionItems}
        loadError={staleError}
        request={id => fetch(`/api/archive/${encodeURIComponent(id)}`, { method: 'POST' })}
        concurrency={2}
        onDone={loadStale}
      />
      <CleanupAction
        title="Delete old archived sessions"
        hint="Archived sessions nobody opened for this long. Deletes the conversation for good. Archived notes are never touched."
        verb={['Delete', 'Deleted']}
        noun={['archived session', 'archived sessions']}
        danger
        days={archiveDays}
        onDaysChange={setArchiveDays}
        items={archiveItems}
        loadError={archiveError}
        request={id => fetch(`/api/archive/${encodeURIComponent(id)}`, { method: 'DELETE' })}
        concurrency={6}
        onDone={loadArchives}
      />
      <CleanupAction
        title="Delete old plans"
        hint="Plans not updated for this long, whatever their status. Deletes them for good."
        verb={['Delete', 'Deleted']}
        noun={['plan', 'plans']}
        danger
        days={planDays}
        onDaysChange={setPlanDays}
        items={planItems}
        loadError={planError}
        request={id => fetch(`/api/artifacts/${encodeURIComponent(id)}`, { method: 'DELETE' })}
        concurrency={6}
        onDone={loadPlans}
      />
    </div>
  );
}
