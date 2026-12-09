import React, { useCallback, useEffect, useRef, useState } from 'react';
import styles from './mobile.module.css';

/** The same three notes as the desktop Notes tab: this session's, its room's
 *  (the room config's `description`) and the global scratchpad. A plain
 *  textarea here — the desktop rich editor is too fiddly on a phone, and both
 *  edit the same markdown. */
export type NotesScope = 'session' | 'room' | 'global';

const SAVE_DELAY_MS = 500;
const SCOPE_KEY = 'overlord:mobileNotesScope';

interface Store { load: () => Promise<string>; save: (text: string) => Promise<unknown> }

function json(method: string, body: unknown): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

function ok(r: Response): Response {
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r;
}

export function notesStore(scope: NotesScope, sessionId: string, cwd: string): Store {
  if (scope === 'session') {
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/notes`;
    return {
      load: () => fetch(url).then(ok).then(r => r.json() as Promise<{ notes?: string }>).then(d => d.notes ?? ''),
      save: notes => fetch(url, json('PUT', { notes })).then(ok),
    };
  }
  if (scope === 'room') {
    return {
      load: () => fetch(`/api/room-config?cwd=${encodeURIComponent(cwd)}`).then(ok)
        .then(r => r.json() as Promise<{ description?: string }>).then(d => d.description ?? ''),
      save: description => fetch('/api/room-config', json('POST', { cwd, description })).then(ok),
    };
  }
  return {
    load: () => fetch('/api/scratchpad').then(ok).then(r => r.json() as Promise<{ content?: string }>).then(d => d.content ?? ''),
    save: content => fetch('/api/scratchpad', json('PUT', { content })).then(ok),
  };
}

export type NotesFilled = Record<NotesScope, boolean>;

const hasText = (v: string) => v.trim() !== '';

/** Which of the three notes hold text — for the yellow dots. Loaded once per
 *  session / room; the sheet reports edits through `mark`. */
export function useNotesFilled(sessionId: string | undefined, cwd: string | undefined): [NotesFilled, (scope: NotesScope, text: string) => void] {
  const [filled, setFilled] = useState<NotesFilled>({ session: false, room: false, global: false });
  useEffect(() => {
    if (!sessionId || !cwd) return;
    let cancelled = false;
    (['session', 'room', 'global'] as const).forEach(scope => {
      notesStore(scope, sessionId, cwd).load()
        .then(v => { if (!cancelled) setFilled(f => (f[scope] === hasText(v) ? f : { ...f, [scope]: hasText(v) })); })
        .catch(() => { /* no dot is the safe default */ });
    });
    return () => { cancelled = true; };
  }, [sessionId, cwd]);
  const mark = useCallback((scope: NotesScope, text: string) => {
    setFilled(f => (f[scope] === hasText(text) ? f : { ...f, [scope]: hasText(text) }));
  }, []);
  return [filled, mark];
}

function loadScope(): NotesScope {
  try {
    const v = localStorage.getItem(SCOPE_KEY);
    return v === 'room' || v === 'global' ? v : 'session';
  } catch { return 'session'; }
}

type SaveState = 'loading' | 'unreadable' | 'saved' | 'editing' | 'saving' | 'failed';

export function NotesSheet({ sessionId, cwd, roomName, filled, onEdit, onClose }: {
  sessionId: string;
  cwd: string;
  roomName: string;
  filled: NotesFilled;
  onEdit: (scope: NotesScope, text: string) => void;
  onClose: () => void;
}) {
  const [scope, setScope] = useState<NotesScope>(loadScope);
  const [text, setText] = useState('');
  const [state, setState] = useState<SaveState>('loading');
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; run: () => void } | null>(null);

  const flush = () => {
    const p = pending.current;
    if (!p) return;
    clearTimeout(p.timer);
    pending.current = null;
    p.run();
  };

  useEffect(() => {
    let cancelled = false;
    setState('loading');
    setText('');
    notesStore(scope, sessionId, cwd).load()
      .then(v => { if (!cancelled) { setText(v); setState('saved'); onEdit(scope, v); } })
      .catch(() => { if (!cancelled) setState('unreadable'); });
    return () => { cancelled = true; flush(); };
    // flush reads a ref only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, sessionId, cwd]);

  const edit = (value: string) => {
    setText(value);
    onEdit(scope, value);
    setState('editing');
    if (pending.current) clearTimeout(pending.current.timer);
    const store = notesStore(scope, sessionId, cwd);
    const run = () => {
      setState('saving');
      store.save(value).then(() => setState(s => (s === 'saving' ? 'saved' : s))).catch(() => setState('failed'));
    };
    pending.current = { timer: setTimeout(() => { pending.current = null; run(); }, SAVE_DELAY_MS), run };
  };

  const pick = (next: NotesScope) => {
    if (next === scope) return;
    setScope(next);
    try { localStorage.setItem(SCOPE_KEY, next); } catch { /* per-device convenience only */ }
  };

  const close = () => { flush(); onClose(); };

  const scopes: { id: NotesScope; label: string }[] = [
    { id: 'session', label: 'Session' },
    { id: 'room', label: roomName || 'Room' },
    { id: 'global', label: 'Global' },
  ];
  const status = { loading: 'Loading…', unreadable: 'Could not load — reopen to retry', saved: 'Saved', editing: 'Editing…', saving: 'Saving…', failed: 'Not saved — check the connection' }[state];

  return (
    <div className={styles.notesSheet} role="dialog" aria-label="Notes">
      <header className={styles.notesHeader}>
        <h2 className={styles.notesTitle}>Notes</h2>
        <span className={`${styles.notesStatus} ${state === 'failed' || state === 'unreadable' ? styles.notesFailed : ''}`} role="status">{status}</span>
        <button className={`${styles.primaryBtn} ${styles.notesDone}`} onClick={close}>Close</button>
      </header>
      <div className={styles.notesScopes} role="tablist" aria-label="Whose notes">
        {scopes.map(s => (
          <button key={s.id} role="tab" aria-selected={scope === s.id}
            className={`${styles.notesTab} ${scope === s.id ? styles.notesTabOn : ''}`}
            onClick={() => pick(s.id)}>
            <span className={styles.notesTabLabel}>{s.label}</span>
            {filled[s.id] && <span className={styles.notesDot} aria-label="has notes" />}
          </button>
        ))}
      </div>
      <textarea
        className={styles.notesText}
        value={text}
        disabled={state === 'loading' || state === 'unreadable'}
        placeholder={scope === 'session' ? 'Notes for this session…' : scope === 'room' ? 'Notes for this room…' : 'Notes for every room and session…'}
        onChange={e => edit(e.target.value)}
      />
    </div>
  );
}
