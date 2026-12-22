import { useCallback, useEffect, useState } from 'react';

/** How a panel splits its width with the right context column:
 *  `split` both, `context` the column alone, `main` the middle alone.
 *  One choice for every panel, remembered until changed. */
export type ContextLayout = 'split' | 'context' | 'main';

export const CONTEXT_LAYOUT_KEY = 'overlord:contextLayout';
const EVENT = 'overlord:context-layout';
const LAYOUTS: readonly ContextLayout[] = ['split', 'context', 'main'];

export function readContextLayout(): ContextLayout {
  try {
    const v = localStorage.getItem(CONTEXT_LAYOUT_KEY) as ContextLayout | null;
    return v && LAYOUTS.includes(v) ? v : 'split';
  } catch { return 'split'; }
}

export function setContextLayout(next: ContextLayout): void {
  try {
    if (next === 'split') localStorage.removeItem(CONTEXT_LAYOUT_KEY);
    else localStorage.setItem(CONTEXT_LAYOUT_KEY, next);
  } catch { /* private mode: still switches for this page */ }
  window.dispatchEvent(new CustomEvent(EVENT, { detail: next }));
}

export function useContextLayout(): [ContextLayout, (next: ContextLayout) => void] {
  const [layout, setLayout] = useState<ContextLayout>(readContextLayout);
  useEffect(() => {
    const on = (e: Event) => setLayout((e as CustomEvent<ContextLayout>).detail);
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, []);
  return [layout, useCallback((next: ContextLayout) => setContextLayout(next), [])];
}
