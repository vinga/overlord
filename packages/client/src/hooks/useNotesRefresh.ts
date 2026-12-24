import { useEffect, useRef } from 'react';

const REFRESH_MS = 4_000;

/** Keep an open notes editor current when an agent writes the same notes
 *  (`ovr note`): otherwise the next keystroke would save the old text over it.
 *  `idle` must be false while the editor holds unsaved text. */
export function useNotesRefresh({ id, active, idle, load, apply }: {
  /** Identity of the notes; a reply for another id is dropped. */
  id: string;
  active: boolean;
  idle: () => boolean;
  load: () => Promise<string>;
  apply: (notes: string) => void;
}): void {
  const latest = useRef({ idle, load, apply });
  latest.current = { idle, load, apply };
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const tick = () => {
      if (document.hidden || !latest.current.idle()) return;
      latest.current.load()
        .then(v => { if (!cancelled && latest.current.idle()) latest.current.apply(v); })
        .catch(() => {});
    };
    const timer = setInterval(tick, REFRESH_MS);
    window.addEventListener('focus', tick);
    return () => { cancelled = true; clearInterval(timer); window.removeEventListener('focus', tick); };
  }, [id, active]);
}
