import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { SessionNotesEditor } from './SessionNotesEditor';
import { updateNoteFirstLine } from '../hooks/useNotesSummaries';
import { useNotesRefresh } from '../hooks/useNotesRefresh';
import styles from './ContextView.module.css';

/** What a context column shows: its usual cards, the session's questions,
 *  or one of three notes — the session's, the room's, or the global scratchpad. */
export type ContextView = 'context' | 'questions' | 'notes' | 'room' | 'global';
const VIEWS: readonly ContextView[] = ['context', 'questions', 'notes', 'room', 'global'];

// ── Which notes have content ────────────────────────────────────────────────
// One shared map, so a tab's dot follows edits made in any context column.
// Keys: `s:<sessionId>`, `r:<cwd>`, `g`. Refetched when a column mounts, so
// edits made elsewhere (Notes tabs, scratchpad popup) show on the next visit.

const filled = new Map<string, boolean>();
const filledListeners = new Set<() => void>();

function setFilled(key: string, content: string): void {
  const next = content.trim() !== '';
  if (filled.get(key) === next) return;
  filled.set(key, next);
  filledListeners.forEach(l => l());
}

const sessionKey = (sessionId: string) => `s:${sessionId}`;
const roomKey = (cwd: string) => `r:${cwd}`;
const GLOBAL_KEY = 'g';

const loadSessionNotes = (sessionId: string) =>
  fetch(`/api/sessions/${encodeURIComponent(sessionId)}/notes`)
    .then(r => r.json() as Promise<{ notes?: string }>).then(d => d.notes ?? '');
const loadRoomNotes = (cwd: string) =>
  fetch(`/api/room-config?cwd=${encodeURIComponent(cwd)}`)
    .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() as Promise<{ description?: string }>; })
    .then(d => d.description ?? '');
const loadGlobalNotes = () =>
  fetch('/api/scratchpad').then(r => r.json() as Promise<{ content?: string }>).then(d => d.content ?? '');

/** Whether the session's, room's and global notes hold more than whitespace. */
export function useNotesFilled({ sessionId, cwd }: { sessionId?: string; cwd?: string }): { notes: boolean; room: boolean; global: boolean } {
  const [, rerender] = useState(0);
  useEffect(() => {
    const l = () => rerender(n => n + 1);
    filledListeners.add(l);
    return () => { filledListeners.delete(l); };
  }, []);
  useEffect(() => {
    if (sessionId) void loadSessionNotes(sessionId).then(v => setFilled(sessionKey(sessionId), v)).catch(() => {});
  }, [sessionId]);
  useEffect(() => {
    if (cwd) void loadRoomNotes(cwd).then(v => setFilled(roomKey(cwd), v)).catch(() => {});
  }, [cwd]);
  useEffect(() => {
    void loadGlobalNotes().then(v => setFilled(GLOBAL_KEY, v)).catch(() => {});
  }, []);
  return {
    notes: !!sessionId && filled.get(sessionKey(sessionId)) === true,
    room: !!cwd && filled.get(roomKey(cwd)) === true,
    global: filled.get(GLOBAL_KEY) === true,
  };
}

function readViews(storageKey: string): Record<string, ContextView> {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey) ?? '{}') as unknown;
    return raw && typeof raw === 'object' ? raw as Record<string, ContextView> : {};
  } catch { return {}; }
}

function loadView(storageKey: string, id: string | undefined, allowed: readonly ContextView[]): ContextView {
  const v = id ? readViews(storageKey)[id] : undefined;
  if (v && VIEWS.includes(v) && allowed.includes(v)) return v;
  // Room / Global notes used to be top-level tabs; they now live under Notes.
  if ((v === 'room' || v === 'global') && allowed.includes('notes')) return 'notes';
  return 'context';
}

function saveView(storageKey: string, id: string, view: ContextView): void {
  try {
    const views = readViews(storageKey);
    if (view === 'context') delete views[id]; else views[id] = view;
    localStorage.setItem(storageKey, JSON.stringify(views));
  } catch { /* per-viewer convenience only */ }
}

/** The column's view, remembered per id (session or room) in one localStorage
 *  map. Absent means the default view, so only ids switched away take space. */
export function useContextView(storageKey: string, id: string | undefined, allowed: readonly ContextView[]): [ContextView, (next: ContextView) => void] {
  const [view, setView] = useState<ContextView>(() => loadView(storageKey, id, allowed));
  // `allowed` is a module constant at every call site.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setView(loadView(storageKey, id, allowed)); }, [storageKey, id]);
  const switchView = (next: ContextView) => {
    setView(next);
    if (id) saveView(storageKey, id, next);
  };
  return [view, switchView];
}

export interface ContextTab { view: ContextView; label: string; title?: string }

export function ContextViewSwitch({ tabs, view, onChange, filled: hasContent, sub }: {
  tabs: readonly ContextTab[]; view: ContextView; onChange: (v: ContextView) => void;
  /** Notes views holding text — their tab gets a dot. */
  filled?: Partial<Record<ContextView, boolean>>;
  /** Second row that opens under the active tab (Notes' Session / Room / Global). */
  sub?: ReactNode;
}) {
  return (
    <div className={sub ? `${styles.viewSwitchBox} ${styles.viewSwitchOpen}` : styles.viewSwitchBox}>
    <div className={styles.viewSwitch} role="tablist" aria-label="Context view">
      {tabs.map(t => (
        <button
          key={t.view}
          type="button"
          role="tab"
          aria-selected={view === t.view}
          title={t.title}
          className={view === t.view ? styles.viewActive : ''}
          onClick={() => onChange(t.view)}
        >{t.label}{hasContent?.[t.view] && <span className={styles.filledDot} aria-label="has notes" />}</button>
      ))}
    </div>
    {sub}
    </div>
  );
}

export type NotesScope = 'session' | 'room' | 'global';
const NOTES_SCOPE_KEY = 'overlord.notesScope';

function loadScope(allowed: readonly NotesScope[]): NotesScope {
  try {
    const v = localStorage.getItem(NOTES_SCOPE_KEY) as NotesScope | null;
    if (v && allowed.includes(v)) return v;
  } catch { /* per-viewer convenience only */ }
  return allowed[0];
}

/** The Notes tab's scope: Session / Room / Global. Session is omitted in the
 *  room column. The chosen scope is remembered per viewer. */
export function useNotesScope({ sessionId, cwd }: { sessionId?: string; cwd?: string }) {
  const scopes: NotesScope[] = [...(sessionId ? ['session' as const] : []), ...(cwd ? ['room' as const] : []), 'global'];
  const scopeKey = scopes.join('|');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const allowed = useMemo(() => scopes, [scopeKey]);
  const [scope, setScope] = useState<NotesScope>(() => loadScope(allowed));
  useEffect(() => { setScope(s => (allowed.includes(s) ? s : loadScope(allowed))); }, [allowed]);
  const pick = useCallback((s: NotesScope) => {
    setScope(s);
    try { localStorage.setItem(NOTES_SCOPE_KEY, s); } catch { /* ignore */ }
  }, []);
  const current = allowed.includes(scope) ? scope : allowed[0];
  return { allowed, scope: current, pick };
}

const SCOPE_LABEL: Record<NotesScope, string> = { session: 'Session', room: 'Room', global: 'Global' };
const SCOPE_TITLE: Record<NotesScope, string> = {
  session: "This session's notes", room: "This room's notes", global: 'Shared by every room and session',
};

/** Session / Room / Global, shown as the second row of the tab bar under Notes. */
export function NotesScopeRow({ allowed, scope, pick, filled }: {
  allowed: readonly NotesScope[]; scope: NotesScope; pick: (s: NotesScope) => void;
  filled: { notes: boolean; room: boolean; global: boolean };
}) {
  const has: Record<NotesScope, boolean> = { session: filled.notes, room: filled.room, global: filled.global };
  return (
    <div className={styles.scopeSwitch} role="tablist" aria-label="Notes scope">
      {allowed.map(s => (
        <button key={s} type="button" role="tab" aria-selected={scope === s} title={SCOPE_TITLE[s]}
          className={scope === s ? styles.scopeActive : ''} onClick={() => pick(s)}>
          {SCOPE_LABEL[s]}{has[s] && <span className={styles.filledDot} aria-label="has notes" />}
        </button>
      ))}
    </div>
  );
}

/** The notes editor for the picked scope. */
export function NotesBody({ scope, sessionId, cwd }: { scope: NotesScope; sessionId?: string; cwd?: string }) {
  return (
    <div className={styles.notesTabs}>
      {scope === 'session' && sessionId && <SessionContextNotes sessionId={sessionId} />}
      {scope === 'room' && cwd && <RoomContextNotes cwd={cwd} />}
      {scope === 'global' && <GlobalContextNotes />}
    </div>
  );
}

const SAVE_DELAY_MS = 500;

interface NotesProps {
  /** Reload whenever this changes (session or room identity). */
  id: string;
  /** Key in the shared has-content map, kept current while typing. */
  filledKey: string;
  load: () => Promise<string>;
  save: (notes: string) => Promise<unknown>;
  placeholder?: string;
}

/** Notes in a context column. Loads on mount, saves 500ms after the last
 *  keystroke, and flushes a pending save when the view switches away. */
function ContextNotes({ id, filledKey, load, save, placeholder }: NotesProps) {
  const [notes, setNotes] = useState<string | null>(null);
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; value: string } | null>(null);
  const editedAt = useRef(0);
  const saveRef = useRef(save);
  saveRef.current = save;

  useEffect(() => {
    let cancelled = false;
    setNotes(null);
    load()
      .then(v => { setFilled(filledKey, v); if (!cancelled) setNotes(v); })
      .catch(() => { if (!cancelled) setNotes(''); });
    return () => {
      cancelled = true;
      const p = pending.current;
      if (p) { clearTimeout(p.timer); void saveRef.current(p.value).catch(() => {}); pending.current = null; }
    };
    // `load` is a fresh closure each render; `id` is what identifies the notes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useNotesRefresh({
    id,
    active: notes !== null,
    // The save goes out 500ms after the last keystroke; allow it time to land.
    idle: () => !pending.current && Date.now() - editedAt.current > 3_000,
    load,
    apply: v => { setFilled(filledKey, v); setNotes(v); },
  });

  if (notes === null) return <p className={styles.loading}>Loading…</p>;

  return (
    <div className={styles.notesView}>
      <SessionNotesEditor
        value={notes}
        placeholder={placeholder}
        onChange={value => {
          setNotes(value);
          editedAt.current = Date.now();
          setFilled(filledKey, value);
          if (pending.current) clearTimeout(pending.current.timer);
          const timer = setTimeout(() => { pending.current = null; void saveRef.current(value).catch(() => {}); }, SAVE_DELAY_MS);
          pending.current = { timer, value };
        }}
      />
    </div>
  );
}

/** The session's notes — same store as the session's Notes tab. */
export function SessionContextNotes({ sessionId }: { sessionId: string }) {
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/notes`;
  return (
    <ContextNotes
      id={sessionId}
      filledKey={sessionKey(sessionId)}
      load={() => loadSessionNotes(sessionId)}
      save={notes => fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notes }),
      }).then(() => updateNoteFirstLine(sessionId, notes))}
    />
  );
}

/** The room's notes — the room config's `description`, also edited in the
 *  room's Details tab. */
export function RoomContextNotes({ cwd }: { cwd: string }) {
  return (
    <ContextNotes
      id={cwd}
      filledKey={roomKey(cwd)}
      placeholder="Describe this room… headings, bullets, links"
      load={() => loadRoomNotes(cwd)}
      save={description => fetch('/api/room-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd, description }),
      })}
    />
  );
}

/** The global scratchpad — the same file as the header's scratchpad popup. */
export function GlobalContextNotes() {
  return (
    <ContextNotes
      id="global"
      filledKey={GLOBAL_KEY}
      placeholder="Notes for every room and session…"
      load={loadGlobalNotes}
      save={content => fetch('/api/scratchpad', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      })}
    />
  );
}
