// Shared "Compacting conversation" detector for both PTY and bridge output streams.
// Maintains a rolling stripped-text buffer per key so matches across chunk boundaries
// are caught. Clears after every successful match to prevent duplicate triggers on the
// same spinner frame sequence.

/** How long a PTY-detected compaction stays "compacting" without a boundary.
 *  An idle compaction of ~290k tokens took ~5 min; the boundary normally
 *  releases it much sooner. */
export const COMPACT_STICKY_TTL_MS = 15 * 60_000;

/** Transcript quiet this long when a compaction starts = Claude Code's idle
 *  compaction (runs ~55 min after the last turn), not one inside a turn. */
const IDLE_COMPACT_QUIET_MS = 60_000;

export function isIdleCompaction(lastActivity: string | undefined, now: number): boolean {
  if (!lastActivity) return false;
  const t = Date.parse(lastActivity);
  return Number.isFinite(t) && now - t > IDLE_COMPACT_QUIET_MS;
}

/** The rendered screen has Claude's compaction status line: spinner glyph at
 *  column 0, then the words. Printed code, diffs and tool output are indented
 *  or prefixed, so they never start a row this way. */
export function screenShowsCompacting(screen: string | null): boolean {
  return !!screen && /^[·✢✳✶✻✽*] Compacting conversation/m.test(screen);
}

const BUF_SIZE = 500;
const buffers = new Map<string, string>();

function stripForMatch(raw: string): string {
  return raw
    // Claude's TUI draws a space as "cursor forward" (ESC[1C) — keep it as a
    // space, or "Compacting conversation" reads "Compactingconversation".
    .replace(/\x1b\[(\d*)C/g, (_m, n: string) => ' '.repeat(Math.min(Number(n) || 1, 8)))
    .replace(/\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g, '')
    .replace(/\x1b\].*?(?:\x1b\\|\x07)/g, '')
    .replace(/\x1b[^[\]]/g, '')
    .replace(/\x1b/g, '')
    // Keep the spinner glyph (as "*") — it tells the real status line apart
    // from the same words in code or text a session prints.
    .replace(/[·✢✳✶✻✽]/g, '*')
    .replace(/[^\x20-\x7e\n\t\r]/g, (ch) => /\s/.test(ch) ? ' ' : '');
}

export function feedCompactDetector(
  key: string,
  chunk: string,
  onDetect: (line: string) => void,
): void {
  // Hot path: PTY data callback fires hundreds of times per second during
  // session resume / claude streaming. The 5 regex passes in stripForMatch
  // are expensive — gate on a cheap substring before doing any of it.
  // Compact spinner always emits the literal "ompacting" (covers case where
  // 'C' falls on a chunk boundary). Anything else cannot become a match no
  // matter how the rolling buffer concatenates.
  const prev = buffers.get(key) ?? '';
  if (!prev && chunk.indexOf('ompacting') === -1) return;
  const stripped = stripForMatch(chunk);
  const combined = (prev + stripped).slice(-BUF_SIZE);
  buffers.set(key, combined);
  // Only the status line: spinner glyph, then the words. A session printing
  // this file or a diff of it must not read as compacting.
  const match = combined.match(/\*[ \t]*(Compacting conversation[^\n\r]*)/);
  if (match) {
    onDetect(match[1].trim());
    buffers.set(key, '');
  }
}

export function clearCompactDetector(key: string): void {
  buffers.delete(key);
}
