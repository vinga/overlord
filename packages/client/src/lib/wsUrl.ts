/**
 * WebSocket endpoint on the page's own origin. Vite proxies `/ws` to the server
 * in dev, and the server serves the built client itself, so the same URL works
 * on localhost and through a remote hostname (a phone has no server on its own
 * `localhost`).
 */
export function wsUrl(
  loc: Pick<Location, 'protocol' | 'host'> = window.location,
  opts: { lite?: boolean } = {},
): string {
  const scheme = loc.protocol === 'https:' ? 'wss' : 'ws';
  // `lite` is in the URL, not a message: the server sends a snapshot the moment
  // the socket opens, and a phone must never be sent the full one.
  return `${scheme}://${loc.host}/ws${opts.lite ? '?lite=1' : ''}`;
}
