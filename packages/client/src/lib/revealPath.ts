const PLATFORM = typeof navigator !== 'undefined' ? navigator.platform || navigator.userAgent : '';
const IS_MAC = /Mac/i.test(PLATFORM);
const IS_WIN = /Win/i.test(PLATFORM);

export const FOLDER_APP = IS_MAC ? 'Finder' : IS_WIN ? 'Explorer' : 'file manager';
export const REVEAL_LABEL = IS_MAC ? 'Reveal in Finder' : IS_WIN ? 'Show in Explorer' : 'Show in folder';

/** Files `/api/reveal-path` opens in the system browser instead of selecting. */
export const isBrowserFile = (path: string): boolean => /\.html?$/i.test(path);

/** Select a file in the OS file manager, or with `open`: open a folder there /
 *  an HTML file in the system browser. Resolves to an error message or null. */
export async function revealInOs(abs: string, open: boolean): Promise<string | null> {
  try {
    const r = await fetch('/api/reveal-path', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: abs, open }),
    });
    if (r.ok) return null;
    const body = await r.json().catch(() => ({})) as { error?: string };
    return body.error ?? `Error ${r.status}`;
  } catch (err) {
    return String(err);
  }
}
