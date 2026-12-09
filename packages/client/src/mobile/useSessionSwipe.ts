import { useEffect, useRef, type TouchEvent, type MouseEvent } from 'react';

/** null is the list; it participates in the same loop as the starred views. */
export function swipeDestination(ids: readonly string[], current: string | null, direction: -1 | 1): string | null | undefined {
  if (ids.length === 0) return current === null ? undefined : null;
  const index = current === null ? 0 : ids.indexOf(current) + 1;
  if (current !== null && index === 0) return direction === -1 ? null : ids[0];
  const next = (index + direction + ids.length + 1) % (ids.length + 1);
  return next === 0 ? null : ids[next - 1];
}
export function swipeDirection(dx: number, dy: number): -1 | 1 | null {
  return Math.abs(dx) >= 60 && Math.abs(dx) > Math.abs(dy) * 1.15 ? (dx < 0 ? 1 : -1) : null;
}
function blocked(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true;
  if (target.closest('input, textarea, select, [contenteditable="true"], pre, code, [role="menu"], [data-no-session-swipe]')) return true;
  const dialog = target.closest('[role="dialog"]');
  if (dialog && dialog.getAttribute('aria-label') !== 'Session details') return true;
  const control = target.closest('button, a');
  if (control && !control.hasAttribute('data-session-swipe-surface')) return true;
  // Let a wide table or code block keep its own horizontal scrolling.
  for (let el: Element | null = target; el; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 2 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

export function useSessionSwipe(navigate: (direction: -1 | 1) => void) {
  const gesture = useRef<{ x: number; y: number; at: number; horizontal?: boolean } | null>(null);
  const suppressClickUntil = useRef(0);
  useEffect(() => {
    // React touchmove listeners can be passive. Once a horizontal swipe is
    // clear, prevent native scrolling from cancelling it halfway through.
    const move = (event: globalThis.TouchEvent) => {
      const start = gesture.current, touch = event.touches[0];
      if (!start || !touch) return;
      if (event.touches.length !== 1) { gesture.current = null; return; }
      const dx = Math.abs(touch.clientX - start.x), dy = Math.abs(touch.clientY - start.y);
      if (!start.horizontal && dy > 28 && dy > dx * 1.7) { gesture.current = null; return; }
      if (start.horizontal || (dx > 12 && dx > dy * 1.15)) {
        start.horizontal = true;
        if (event.cancelable) event.preventDefault();
      }
    };
    window.addEventListener('touchmove', move, { passive: false, capture: true });
    return () => window.removeEventListener('touchmove', move, { capture: true });
  }, []);
  return {
    onTouchStartCapture(e: TouchEvent) {
      const t = e.touches[0];
      gesture.current = e.touches.length === 1 && t && t.clientX >= 24 && t.clientX <= window.innerWidth - 24 && !blocked(e.target)
        ? { x: t.clientX, y: t.clientY, at: Date.now() } : null;
    },
    onTouchCancelCapture() { gesture.current = null; },
    onTouchEndCapture(e: TouchEvent) {
      const start = gesture.current, t = e.changedTouches[0]; gesture.current = null;
      if (!start || !t || Date.now() - start.at > 1000 || window.getSelection()?.isCollapsed === false) return;
      const direction = swipeDirection(t.clientX - start.x, t.clientY - start.y);
      if (!direction) return;
      if (e.cancelable) e.preventDefault();
      suppressClickUntil.current = Date.now() + 350;
      navigate(direction);
    },
    onClickCapture(e: MouseEvent) {
      if (Date.now() < suppressClickUntil.current) { e.preventDefault(); e.stopPropagation(); }
    },
  };
}
