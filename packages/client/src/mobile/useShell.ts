import { useEffect, useState } from 'react';
import { MOBILE_MAX_WIDTH, SHELL_OVERRIDE_KEY, overrideFromSearch, resolveShell, type Shell } from './shell';

function readStored(): string | null {
  try { return localStorage.getItem(SHELL_OVERRIDE_KEY); } catch { return null; }
}

/** Persist a `?desktop=1` / `?mobile=1` / `?shell=auto` choice once, at boot. */
function rememberOverride(): void {
  const fromUrl = overrideFromSearch(window.location.search);
  if (!fromUrl) return;
  try {
    if (fromUrl === 'auto') localStorage.removeItem(SHELL_OVERRIDE_KEY);
    else localStorage.setItem(SHELL_OVERRIDE_KEY, fromUrl);
  } catch { /* private mode */ }
}

export function useShell(): Shell {
  const query = `(max-width: ${MOBILE_MAX_WIDTH}px)`;
  const [narrow, setNarrow] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    rememberOverride();
    const mq = window.matchMedia(query);
    const onChange = () => setNarrow(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [query]);
  return resolveShell({ search: window.location.search, stored: readStored(), narrow });
}
