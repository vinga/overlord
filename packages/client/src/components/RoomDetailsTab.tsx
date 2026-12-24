import { useEffect, useMemo, useRef, useState } from 'react';
import type { Artifact, ArtifactStatus, Session } from '../types';
import { useArtifactsByCwd } from '../hooks/useArtifactsByCwd';
import { useNotesRefresh } from '../hooks/useNotesRefresh';
import { DEFAULT_PURGE_DAYS, selectOldPlans } from '../lib/olderThan';
import { BulkPurge } from './BulkPurge';
import styles from './RoomDetailsTab.module.css';
import editorStyles from './FileEditorOverlay.module.css';
import { RichMarkdownPane } from './FileEditorOverlay';

interface Props {
  cwd: string;
}

const AUTOSAVE_DELAY_MS = 800;
const DESCRIPTION_MODE_KEY = 'overlord:roomDescriptionMode';

type DescriptionMode = 'rich' | 'edit';

export function RoomDetailsTab({ cwd }: Props) {
  // Rich markdown by default, like the room file browser; the source view is
  // one click away and remembered.
  const [mode, setMode] = useState<DescriptionMode>(() => {
    try { return localStorage.getItem(DESCRIPTION_MODE_KEY) === 'edit' ? 'edit' : 'rich'; } catch { return 'rich'; }
  });
  const changeMode = (next: DescriptionMode) => {
    setMode(next);
    try { localStorage.setItem(DESCRIPTION_MODE_KEY, next); } catch { /* storage blocked */ }
  };
  const [description, setDescription] = useState('');
  const [descriptionInitial, setDescriptionInitial] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  const savedRef = useRef('');
  const inFlightRef = useRef(false);
  const pendingRef = useRef<string | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    fetch(`/api/room-config?cwd=${encodeURIComponent(cwd)}`)
      .then(async r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<{ prefix: string; description: string }>;
      })
      .then(cfg => {
        if (cancelled) return;
        const initial = cfg.description ?? '';
        setDescription(initial);
        setDescriptionInitial(initial);
        savedRef.current = initial;
        setLoaded(true);
      })
      .catch(err => { if (!cancelled) { setError(String(err)); setLoaded(true); } });
    return () => { cancelled = true; };
  }, [cwd]);

  useNotesRefresh({
    id: cwd,
    active: loaded,
    idle: () => !inFlightRef.current && pendingRef.current === null && description === savedRef.current,
    load: () => fetch(`/api/room-config?cwd=${encodeURIComponent(cwd)}`)
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() as Promise<{ description?: string }>; })
      .then(c => c.description ?? ''),
    apply: v => { savedRef.current = v; setDescription(v); setDescriptionInitial(v); },
  });

  const persist = async (value: string) => {
    if (inFlightRef.current) {
      pendingRef.current = value;
      return;
    }
    if (value === savedRef.current) return;
    inFlightRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const r = await fetch('/api/room-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, description: value }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      savedRef.current = value;
      setDescriptionInitial(value);
      setSavedAt(Date.now());
    } catch (err) {
      setError(String(err));
    } finally {
      inFlightRef.current = false;
      setSaving(false);
      const next = pendingRef.current;
      if (next !== null && next !== savedRef.current) {
        pendingRef.current = null;
        void persist(next);
      } else {
        pendingRef.current = null;
      }
    }
  };

  const flushNow = () => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (description !== savedRef.current) void persist(description);
  };

  useEffect(() => {
    if (!loaded) return;
    if (description === savedRef.current) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      void persist(description);
    }, AUTOSAVE_DELAY_MS);
    return () => {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
    };
  }, [description, loaded]);

  useEffect(() => {
    return () => {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
        if (description !== savedRef.current) void persist(description);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dirty = description !== descriptionInitial;
  const status = saving
    ? 'Saving…'
    : dirty
      ? 'Unsaved'
      : savedAt
        ? 'Saved'
        : '';

  return (
    <div className={styles.panel}>
      <div className={styles.field}>
        <div className={styles.labelRow}>
          <label className={styles.label} htmlFor="room-description">Notes</label>
          <div className={editorStyles.toggleGroup}>
            <button
              className={`${editorStyles.toggleBtn} ${mode === 'rich' ? editorStyles.active : ''}`}
              onClick={() => changeMode('rich')}
              title="Edit the rendered markdown"
            >Rich</button>
            <button
              className={`${editorStyles.toggleBtn} ${mode === 'edit' ? editorStyles.active : ''}`}
              onClick={() => changeMode('edit')}
              title="Edit the markdown source"
            >Edit</button>
          </div>
        </div>
        {mode === 'rich' ? (
          // Mounted only once loaded: the pane seeds its document from the first
          // `content` it sees. Blur bubbles from the editor to flush the save.
          loaded && (
            <div className={styles.richBox} onBlur={flushNow}>
              <RichMarkdownPane
                content={description}
                onChange={setDescription}
                placeholder="What is this room for?"
              />
            </div>
          )
        ) : (
          <textarea
            id="room-description"
            ref={descriptionRef}
            className={styles.textarea}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            onBlur={flushNow}
            placeholder="What is this room for?"
            disabled={!loaded}
            spellCheck={false}
          />
        )}
        <span className={styles.hint}>
          The first line is shown as a subtitle under the room name. If empty, nothing is shown.
        </span>
      </div>
      <GitIdentity cwd={cwd} />
      <div className={styles.actions}>
        {error
          ? <span className={styles.error}>{error}</span>
          : <span className={dirty || saving ? styles.statusMuted : styles.saved}>{status}</span>}
      </div>
    </div>
  );
}

interface GitIdentityEntry { value: string; origin: string }
interface GitIdentityResponse { git: boolean; name?: GitIdentityEntry | null; email?: GitIdentityEntry | null }

function GitIdentity({ cwd }: { cwd: string }) {
  const [identity, setIdentity] = useState<GitIdentityResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    setIdentity(null);
    fetch(`/api/room-git-identity?cwd=${encodeURIComponent(cwd)}`)
      .then(r => (r.ok ? r.json() as Promise<GitIdentityResponse> : null))
      .then(d => { if (!cancelled) setIdentity(d); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [cwd]);

  if (!identity?.git) return null;
  const { name, email } = identity;
  const origins = [...new Set([name?.origin, email?.origin].filter(Boolean))];
  return (
    <div className={styles.identity}>
      <span className={styles.label}>Git identity</span>
      {name || email
        ? <span className={styles.identityValue}>
            {name?.value ?? <em>no user.name</em>}
            {email && <span className={styles.identityEmail}> &lt;{email.value}&gt;</span>}
          </span>
        : <span className={styles.identityValue}><em>No user.name / user.email configured</em></span>}
      {origins.length > 0 && <span className={styles.hint}>from {origins.join(', ')}</span>}
    </div>
  );
}

function statusClass(s: ArtifactStatus): string {
  switch (s) {
    case 'draft': return styles.planStatusDraft;
    case 'active': return styles.planStatusActive;
    case 'done': return styles.planStatusDone;
    case 'archived': return styles.planStatusArchived;
  }
}

function formatRel(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const diffMs = Date.now() - d.getTime();
  const mins = Math.round(diffMs / 60000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d`;
  return d.toLocaleDateString();
}

interface RoomPlansTabProps {
  cwd: string;
  sessions: Session[];
  customNames: Record<string, string>;
}

export function RoomPlansTab({ cwd, sessions, customNames }: RoomPlansTabProps) {
  const { artifacts, isLoading, refetch } = useArtifactsByCwd(cwd, 'plan');

  const agentName = (overlordId: string): string | undefined => {
    const s = sessions.find(s => s.overlordId === overlordId);
    if (!s) return undefined;
    return customNames[s.sessionId] ?? s.proposedName ?? s.slug ?? s.sessionId.slice(0, 8);
  };

  const sorted: Artifact[] = [...artifacts].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const active = sorted.filter(p => p.status === 'active');
  const rest = sorted.filter(p => p.status !== 'active' && p.status !== 'archived');
  const archived = sorted.filter(p => p.status === 'archived');
  const visible = [...active, ...rest];

  const [oldDays, setOldDays] = useState<number>(DEFAULT_PURGE_DAYS);
  const oldPlanIds = useMemo(() => selectOldPlans(artifacts, oldDays).map(p => p.artifactId), [artifacts, oldDays]);

  const renderCard = (p: Artifact, faded = false) => {
    const agent = agentName(p.overlordId);
    return (
      <div key={p.artifactId} className={`${styles.planCard} ${faded ? styles.planCardArchived : ''}`}>
        <div className={styles.planCardTop}>
          <span className={`${styles.planDot} ${styles['planDot_' + p.status]}`} />
          <span className={styles.planCardTitle} title={p.title}>{p.title || 'Untitled'}</span>
          <span className={styles.planCardTime}>{formatRel(p.updatedAt)}</span>
        </div>
        <div className={styles.planCardMeta}>
          <span className={`${styles.planStatusChip} ${styles['planStatusChip_' + p.status]}`}>{p.status}</span>
          {agent && <span className={styles.planCardAgent}>{agent}</span>}
        </div>
      </div>
    );
  };

  return (
    <div className={styles.plansTab}>
      <div className={styles.plansTabHeader}>
        <span className={styles.plansTabTitle}>Plans</span>
        {!isLoading && <span className={styles.plansTabCount}>{visible.length + archived.length}</span>}
        {!isLoading && artifacts.length > 0 && (
          <BulkPurge
            ids={oldPlanIds}
            days={oldDays}
            onDaysChange={setOldDays}
            noun={['plan', 'plans']}
            staleVerb="not updated"
            deleteUrl={id => `/api/artifacts/${encodeURIComponent(id)}`}
            onDone={refetch}
          />
        )}
      </div>

      {isLoading ? (
        <div className={styles.plansTabEmpty}>Loading…</div>
      ) : visible.length === 0 && archived.length === 0 ? (
        <div className={styles.plansTabEmpty}>No plans for this room yet.</div>
      ) : (
        <div className={styles.plansTabList}>
          {visible.map(p => renderCard(p))}
          {archived.length > 0 && (
            <div className={styles.plansArchivedGroup}>
              <span className={styles.plansArchivedLabel}>Archived · {archived.length}</span>
              {archived.map(p => renderCard(p, true))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
