import { useCallback, useEffect, useState } from 'react';
import type { RoomAnswerHead } from '../../types';

/** A room answer's text is read when it is first shown, then kept: it never changes under the same head. */
const texts = new Map<string, string>();

export function useAnswerText(cwd: string | undefined, head: RoomAnswerHead | undefined, wanted: boolean): { text?: string; failed: boolean; retry: () => void } {
  const key = head && cwd ? `${cwd}|${head.surfaceId}|${head.updatedAt}` : '';
  const id = head?.surfaceId;
  const [, setLoaded] = useState(0);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!wanted || !key || !cwd || !id || texts.has(key)) return;
    let alive = true;
    setFailed(false);
    fetch(`/api/views/${encodeURIComponent(id)}/text?cwd=${encodeURIComponent(cwd)}`)
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() as Promise<{ markdown: string }>; })
      .then(b => {
        if (texts.size > 100) texts.clear();
        texts.set(key, b.markdown);
        if (alive) setLoaded(n => n + 1);
      })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [wanted, key, cwd, id, attempt]);
  const retry = useCallback(() => setAttempt(a => a + 1), []);
  return { text: texts.get(key), failed, retry };
}
