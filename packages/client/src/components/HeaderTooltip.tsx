import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import styles from './HeaderTooltip.module.css';

/** Scoped to header badges: the fixed portal escapes the panel's clipping and
 * stacking contexts without changing the global data-tooltip behavior. */
export function HeaderTooltip({ text, className, children }: { text: string; className?: string; children: React.ReactNode }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const tooltip = useRef<HTMLSpanElement>(null);
  const id = useId();
  const open = hovered || focused;
  useLayoutEffect(() => {
    if (!open || !anchor.current || !tooltip.current) { setPosition(null); return; }
    const a = anchor.current.getBoundingClientRect();
    const t = tooltip.current.getBoundingClientRect();
    const below = a.bottom + 7;
    setPosition({
      top: Math.max(8, Math.min(below + t.height <= window.innerHeight - 8 ? below : a.top - t.height - 7, window.innerHeight - t.height - 8)),
      left: Math.max(8, Math.min(a.left + (a.width - t.width) / 2, window.innerWidth - t.width - 8)),
    });
    const close = () => { setHovered(false); setFocused(false); };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', key);
    };
  }, [open, text]);
  return <span ref={anchor} className={className} tabIndex={0} aria-describedby={open ? id : undefined}
    onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
    onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
    {children}
    {open && createPortal(<span ref={tooltip} id={id} role="tooltip" className={styles.tooltip}
      style={{ top: position?.top ?? 0, left: position?.left ?? 0, visibility: position ? 'visible' : 'hidden' }}>{text}</span>, document.body)}
  </span>;
}
