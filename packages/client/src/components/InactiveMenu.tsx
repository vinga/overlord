import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ICONS, MenuDivider, MenuItem } from './DeskMenu';

export interface InactiveMenuItem { id: string; name: string; starred?: boolean }

const plural = (n: number) => `${n} ${n === 1 ? 'session' : 'sessions'}`;

/** Menu of a room's "Inactive" group: delete every session listed in it. The
 *  first click shows the names, the second one deletes exactly those. */
export function InactiveMenu({ at, items, onDelete, onDismiss }: {
  /** Viewport point to open at. */
  at: { x: number; y: number };
  /** The group's rows when the menu opened. */
  items: InactiveMenuItem[];
  onDelete: (ids: string[]) => void;
  onDismiss: () => void;
}) {
  const [armed, setArmed] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: at.x, top: at.y });
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  useEffect(() => {
    const dismiss = () => dismissRef.current();
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) dismiss(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') dismiss(); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', dismiss);
    };
  }, []);

  // Kept inside the window; the confirm step is taller than the first one.
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    setPos({
      left: Math.max(8, Math.min(at.x, window.innerWidth - r.width - 8)),
      top: Math.max(8, Math.min(at.y, window.innerHeight - r.height - 8)),
    });
  }, [armed, at.x, at.y]);

  return createPortal(
    <div ref={ref} role="menu" aria-label="Inactive sessions" style={{
      position: 'fixed', ...pos, background: '#1e1e2e', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 8,
      padding: 4, boxShadow: '0 8px 32px rgba(0,0,0,0.4)', zIndex: 10000, minWidth: 180, maxWidth: 320,
      fontFamily: 'Inter, system-ui, sans-serif',
    }}>
      {armed && <>
        <div style={{ padding: '8px 12px 6px', fontSize: 12, lineHeight: 1.45, color: 'rgba(255,255,255,0.6)' }}>
          Deletes these conversations for good. Sessions in other groups stay.
        </div>
        <ul style={{ margin: 0, padding: '0 12px 6px', listStyle: 'none', maxHeight: 240, overflowY: 'auto', fontSize: 13, lineHeight: 1.6, color: '#d8d8e0' }}>
          {items.map(i => (
            <li key={i.id} title={i.name} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {i.starred && <span aria-label="starred" style={{ color: '#f2c94c' }}>★ </span>}{i.name}
            </li>
          ))}
        </ul>
        <MenuDivider />
      </>}
      <MenuItem icon={ICONS.trash} label={armed ? `Delete ${plural(items.length)} for good` : 'Delete all…'}
        hint={armed ? undefined : String(items.length)}
        color="#ff6b6b" hover="#ff6b6b" hoverBg="rgba(255,107,107,0.1)"
        onClick={() => { if (armed) { onDelete(items.map(i => i.id)); onDismiss(); } else setArmed(true); }} />
      {armed && <MenuItem icon={ICONS.back} label="Cancel" onClick={onDismiss} />}
    </div>,
    document.body,
  );
}
