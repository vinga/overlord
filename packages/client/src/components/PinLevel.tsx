import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Session } from '../types';
import { sessionDisplayName } from '../lib/sessionRef';
import styles from './PinLevel.module.css';

export type Level = 'room' | 'session';

/** Move a pin between a session and its room; resolves to an error message, or null. */
export async function movePin(pinId: string, to: Level, session: { overlordId?: string; sessionId?: string }): Promise<string | null> {
  try {
    const r = await fetch(`/api/pins/${encodeURIComponent(pinId)}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...session, to }),
    });
    if (r.ok) return null;
    const body = await r.json().catch(() => null) as { error?: string } | null;
    return body?.error ?? `Failed (${r.status})`;
  } catch {
    return 'Network error';
  }
}

export function LevelIcon({ level }: { level: Level }) {
  return (
    <svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      {level === 'room'
        ? <path d="M2 7.5 8 2.5l6 5M3.75 6.25v7.25h8.5V6.25M6.5 13.5v-4h3v4" />
        : <path d="M2.5 3.5h11v7.5H8L5 13.5V11H2.5z" />}
    </svg>
  );
}

interface Props {
  pinId: string;
  level: Level;
  /** The session a room pin moves to, and the one a session pin leaves. */
  overlordId?: string;
  sessionId?: string;
  /** Room view: no single session is in sight, so moving down asks which one. */
  sessions?: Session[];
  /** After a successful move, for views the snapshot does not refresh. */
  onMoved?: () => void;
  /** Moves something other than a pin; resolves to an error message, or null. */
  move?: (to: Level, session: { overlordId?: string; sessionId?: string }) => Promise<string | null>;
}

/** Always-visible tag saying whether a pin belongs to the room or to one
 *  session. Click moves the pin to the other level. */
export function PinLevel({ pinId, level, overlordId, sessionId, sessions, onMoved, move }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ left: number; top: number } | null>(null);
  const ref = useRef<HTMLSpanElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(null), 4000);
    return () => clearTimeout(t);
  }, [error]);

  const isOpen = menu !== null;
  useEffect(() => {
    if (!isOpen) return;
    menuRef.current?.querySelector('button')?.focus();
    const down = (e: MouseEvent) => {
      const n = e.target as Node;
      if (!menuRef.current?.contains(n) && !ref.current?.contains(n)) setMenu(null);
    };
    const scroll = (e: Event) => { if (!menuRef.current?.contains(e.target as Node)) setMenu(null); };
    document.addEventListener('mousedown', down);
    window.addEventListener('scroll', scroll, true);
    return () => { document.removeEventListener('mousedown', down); window.removeEventListener('scroll', scroll, true); };
  }, [isOpen]);

  const target = overlordId !== undefined ? { overlordId } : sessionId !== undefined ? { sessionId } : undefined;
  const go = async (to: Level, session: { overlordId?: string; sessionId?: string }) => {
    setMenu(null);
    setError(null);
    setBusy(true);
    const err = await (move ? move(to, session) : movePin(pinId, to, session));
    if (!err) onMoved?.();
    if (!alive.current) return;
    setBusy(false);
    setError(err);
  };
  const activate = (e: React.SyntheticEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (busy) return;
    if (target) { void go(level === 'room' ? 'session' : 'room', target); return; }
    if (menu) { setMenu(null); return; }
    const r = ref.current!.getBoundingClientRect();
    const height = Math.min(280, 36 + 30 * Math.max(1, sessions?.length ?? 0));
    setMenu({
      left: Math.max(8, Math.min(r.left, window.innerWidth - 248)),
      top: r.bottom + 4 + height > window.innerHeight ? Math.max(8, r.top - 4 - height) : r.bottom + 4,
    });
  };

  const name = level === 'room' ? 'Room' : 'Session';
  const hint = error ? `Not moved: ${error}`
    : level === 'session' ? 'Pinned to this session only. Click to move it to the room.'
    : target ? 'Pinned to the room: every session here sees it. Click to keep it in this session only.'
    : 'Pinned to the room: every session here sees it. Click to move it to one session.';
  return (
    <>
      {/* A span, not a button: ticket and PR chips are links, and a button may not nest in one. */}
      <span
        ref={ref}
        role="button"
        tabIndex={0}
        className={styles.level}
        data-pin-level={level}
        data-error={error ? true : undefined}
        aria-busy={busy || undefined}
        aria-haspopup={target ? undefined : 'menu'}
        aria-expanded={target ? undefined : isOpen}
        aria-label={error ? hint : `${name} pin. ${level === 'session' ? 'Move to the room' : target ? 'Move to this session' : 'Move to a session'}`}
        title={hint}
        onClick={activate}
        onMouseDown={e => e.stopPropagation()}
        onDoubleClick={e => { e.preventDefault(); e.stopPropagation(); }}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') activate(e); }}
      >
        <LevelIcon level={level} />{error ? 'Not moved' : name}
      </span>
      {menu && createPortal(
        // React events bubble through portals: keep them off the chip's link.
        <div
          ref={menuRef}
          className={styles.menu}
          style={menu}
          role="menu"
          aria-label="Move pin to a session"
          onClick={e => e.stopPropagation()}
          onKeyDown={e => {
            e.stopPropagation();
            if (e.key === 'Escape') { setMenu(null); ref.current?.focus(); return; }
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            e.preventDefault();
            const items = [...menuRef.current!.querySelectorAll('button')];
            const i = items.indexOf(document.activeElement as HTMLButtonElement);
            items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
          }}
        >
          <div className={styles.menuHead}>Move to session</div>
          {sessions?.length
            ? sessions.map(s => (
              <button key={s.sessionId} type="button" role="menuitem" className={styles.menuItem}
                onClick={() => void go('session', s.overlordId ? { overlordId: s.overlordId } : { sessionId: s.sessionId })}>
                {sessionDisplayName(s)}
              </button>
            ))
            : <div className={styles.menuEmpty}>No sessions in this room</div>}
        </div>,
        document.body,
      )}
    </>
  );
}

/** Room / Session choice for a new pin. Mouse clicks keep the focus in the open input. */
export function LevelChoice({ value, onChange }: { value: Level; onChange: (v: Level) => void }) {
  return (
    <span className={styles.choice} role="group" aria-label="Pin to">
      {(['room', 'session'] as const).map(l => (
        <button key={l} type="button" className={styles.choiceBtn} aria-pressed={value === l} data-level={l}
          title={l === 'room' ? 'Every session in the room sees it' : 'Only this session'}
          onMouseDown={e => e.preventDefault()} onClick={() => onChange(l)}>
          <LevelIcon level={l} />{l === 'room' ? 'Room' : 'Session'}
        </button>
      ))}
    </span>
  );
}
