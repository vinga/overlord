/** Session title rules: the agent's title sentinel and when a rename applies. */
export const TITLE_SENTINEL_RE = /<<overlord:title>>([\s\S]+?)<<\/overlord:title>>/;

/** Extract the body of a `<<overlord:title>>…<</overlord:title>>` block, trimmed
 *  and capped at 80 chars. Returns undefined when absent or empty. */
export function parseTitleSentinel(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const m = text.match(TITLE_SENTINEL_RE);
  const title = m?.[1].trim().slice(0, 80);
  return title || undefined;
}

/** Name a sentinel rename should produce. Preserves a short uppercase prefix the
 *  user added to group sessions (e.g. "OV", "PS-B"); only the topic is replaced. */
export function nextNameForTitle(proposedName: string | undefined, title: string): string {
  const prefixMatch = proposedName?.match(/^([A-Z][A-Z0-9-]{0,5})\s+/);
  return prefixMatch ? `${prefixMatch[1]} ${title}` : title;
}

export const DEFAULT_AUTO_TITLE_WORDS = 6;

/** A valid word count for the automatic title (whole number, 1–20), else undefined. */
export function parseAutoTitleWords(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 20 ? raw : undefined;
}

/** Title from the first `words` words of a message, `...` when something was
 *  left out, 80 chars at most. Undefined for a slash command or empty text. */
export function titleFromFirstWords(text: string, words: number): string | undefined {
  // Claude Code wraps a pasted prompt in these tags; they are not the user's words.
  const all = text.replace(/<\/?pasted_content\b[^>]*>/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (all.length === 0 || /^\/[\w:-]+$/.test(all[0])) return undefined;
  const title = all.slice(0, words).join(' ');
  if (title.length > 80) return `${title.slice(0, 77).trimEnd()}...`;
  if (all.length <= words) return title;
  return title.length > 77 ? `${title.slice(0, 77).trimEnd()}...` : `${title}...`;
}

/** Whether the insert path (addOrUpdate) should run the sentinel rename.
 *
 *  refreshTranscript only applies the sentinel inside its `changed` branch, so a
 *  session inserted against a transcript that will never be written again
 *  (restore / unarchive / lineage adoption / boot hydration) would keep its
 *  spawn-pool name forever. `titleSentinel` makes this one-shot per record — and
 *  setSessionName stamps it too, so a manual rename is never revived. */
export function shouldApplyTitleOnInsert(
  rec: { titleSentinel?: string } | undefined,
  lastMessage: string | undefined,
): boolean {
  if (!rec || rec.titleSentinel) return false;
  return parseTitleSentinel(lastMessage) !== undefined;
}

/** Patch fragment that marks a still-unapplied sentinel as consumed, so a manual
 *  rename wins over the sentinel sitting in the record's transcript. */
export function titleStampForRename(
  rec: { titleSentinel?: string; lastMessage?: string },
): { titleSentinel: string } | undefined {
  const staleTitle = parseTitleSentinel(rec.lastMessage);
  if (!staleTitle || rec.titleSentinel === staleTitle) return undefined;
  return { titleSentinel: staleTitle };
}

/** Cooldown before a live pid may revive the session it just archived.
 *  Archive kills the process subtree, but the kill is deferred to a
 *  `setImmediate` in deleteSession while SessionWatcher keeps polling — without
 *  this, a dying process re-reporting its sid would instantly undo the archive.
 *  Deliberately outlives DELETED_SID_TTL_MS (60s) so the two windows overlap. */
export const ADOPT_COOLDOWN_MS = 120_000;

/** Whether a live process reporting `sid` should revive the archived record that
 *  still owns it, instead of minting a twin ovrId.
 *
 *  Requires a real pid: only a process reporting through `{pid}.json` counts.
 *  Transcript-scan paths carry no pid and must never revive anything. */
export function shouldAdoptArchived(
  rec: { archive?: { archivedAt: string } } | undefined,
  pid: number,
  now: number,
): boolean {
  if (!pid || pid <= 0) return false;
  if (!rec?.archive) return false;
  const archivedAt = Date.parse(rec.archive.archivedAt);
  // Unparseable archivedAt fails open — such records predate the field and are
  // far older than any cooldown would cover.
  if (Number.isFinite(archivedAt) && now - archivedAt < ADOPT_COOLDOWN_MS) return false;
  return true;
}
