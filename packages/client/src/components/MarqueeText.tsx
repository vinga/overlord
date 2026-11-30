import React, { useEffect, useRef, useState } from 'react';
import styles from './MarqueeText.module.css';

/** Hover this long before a cut-off text starts to scroll. */
const HOVER_DELAY_MS = 600;
/** Scroll speed, px per second — slow enough to read. */
const SPEED_PX_S = 30;

/**
 * Text that ends in "…" when it does not fit, and scrolls to show the rest
 * once the pointer has rested on its row (the parent element) for a moment.
 * Back and forth with a pause at each end, until the pointer leaves. Text that
 * fits never moves. `className` styles the visible box (flex, colour…).
 */
export function MarqueeText({ text, className }: { text: string; className?: string }) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const innerRef = useRef<HTMLSpanElement>(null);
  const [shift, setShift] = useState(0);

  useEffect(() => {
    const box = boxRef.current;
    const row = box?.parentElement;
    if (!box || !row) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const enter = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        // The box clips its overflow, so its scrollWidth is the full text's.
        const overflow = box.scrollWidth - box.clientWidth;
        if (overflow > 2) setShift(Math.ceil(overflow) + 4);
      }, HOVER_DELAY_MS);
    };
    const leave = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      setShift(0);
    };
    row.addEventListener('mouseenter', enter);
    row.addEventListener('mouseleave', leave);
    return () => {
      if (timer) clearTimeout(timer);
      row.removeEventListener('mouseenter', enter);
      row.removeEventListener('mouseleave', leave);
    };
  }, []);

  // Moving takes shift / speed; the keyframes spend 70% of a cycle moving.
  const duration = shift > 0 ? Math.max(2, shift / SPEED_PX_S / 0.7) : 0;
  return (
    <span ref={boxRef} className={`${styles.box} ${shift > 0 ? styles.moving : ''} ${className ?? ''}`}>
      <span
        ref={innerRef}
        className={styles.inner}
        style={shift > 0 ? ({ '--marquee-shift': `-${shift}px`, animationDuration: `${duration}s` } as React.CSSProperties) : undefined}
      >{text}</span>
    </span>
  );
}
