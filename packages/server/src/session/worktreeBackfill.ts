import * as fs from 'fs';
import { isInside, linkedWorktreeRoot, sameWorktreePath, type WorktreeEvent } from '../git/worktrees.js';
import { gatherScanSegments } from './transcriptReader.js';

/** `<transcript>|<folder>` already looked into, so each costs one scan at most. */
const checked = new Set<string>();

/**
 * Transcripts are read from the end, so a worktree the session created long ago
 * (or before Overlord looked for them) is only seen being worked in. For such a
 * folder, read the whole transcript once for the command that created it.
 * Returns `events` with the creation put first, or `events` itself.
 */
export function withOlderWorktrees(
  events: WorktreeEvent[] | undefined,
  known: string[] | undefined,
  transcriptPath: string | undefined,
  sessionCwd: string,
): WorktreeEvent[] | undefined {
  if (!events?.length || !transcriptPath) return events;
  const roots: string[] = [];
  for (const e of events) {
    if (e.added || known?.some(k => isInside(e.path, k))) continue;
    const key = `${transcriptPath}|${e.path}`;
    if (checked.has(key)) continue;
    checked.add(key);
    const root = linkedWorktreeRoot(e.path, sessionCwd);
    if (root && !isInside(sessionCwd, root) && !roots.some(r => sameWorktreePath(r, root))) roots.push(root);
  }
  if (roots.length === 0) return events;
  const older = createdWorktrees(transcriptPath).filter(e => roots.some(r => sameWorktreePath(r, e.path)));
  return older.length > 0 ? [...older, ...events] : events;
}

/** Every worktree creation in the transcript. Parses only the lines that name a
 *  worktree and the results of those calls. */
function createdWorktrees(transcriptPath: string): WorktreeEvent[] {
  let lines: string[];
  try { lines = fs.readFileSync(transcriptPath, 'utf8').split('\n'); } catch { return []; }
  const ids = new Set<string>();
  const wanted = lines.filter(line => {
    const id = /"(?:tool_use_id|call_id)":"([^"]+)"/.exec(line)?.[1];
    if (id && ids.has(id)) return true;
    if (!/worktree|turn_context|session_meta/i.test(line)) return false;
    for (const m of line.matchAll(/"(?:id|call_id)":"([^"]+)"/g)) ids.add(m[1]);
    return true;
  });
  return gatherScanSegments(wanted).worktrees.filter(e => e.added);
}
