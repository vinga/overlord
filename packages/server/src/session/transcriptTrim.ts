import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';

/**
 * Cut the old turns out of a Claude transcript (`.jsonl`), so a resumed
 * session no longer has them in context.
 *
 * The cut always lands on a real user prompt: tool_use / tool_result pairs
 * stay whole, and the first kept prompt becomes the root of the chain
 * (`parentUuid: null`). A running claude holds its context in memory — the
 * caller stops the process before `applyTrim` and resumes it afterwards.
 *
 * A `/compact` summary that stays in the kept part still carries what it
 * summarised; `keptHasCompactSummary` tells the caller so.
 */

export type TrimRefusal = 'nothing-older' | 'everything-older';

export interface TrimPlan {
  /** First line kept (0-based): the prompt, or the bookkeeping lines right before it. */
  cutLine: number;
  /** Line of the first kept prompt; its `parentUuid` is nulled. */
  firstKeptLine: number;
  turnsRemoved: number;
  turnsKept: number;
  /** Timestamp of the oldest removed prompt (epoch ms). */
  oldestRemovedMs: number;
  /** Timestamp of the first kept prompt (epoch ms): nothing older survives. */
  firstKeptMs: number;
  keptHasCompactSummary: boolean;
}

export type TrimPlanResult = { ok: true; plan: TrimPlan } | { ok: false; reason: TrimRefusal };

/** Records with no place in the uuid chain that open a turn; they travel with its prompt. */
const TURN_LEAD_TYPES = new Set(['queue-operation', 'api-request-route']);
/** Request diagnostics. They hold rendered request text, old turns included, and
 *  claude does not need them to resume — dropped from the kept part. */
const REQUEST_RECORD_TYPES = new Set(['api-request', 'api-request-blob', 'api-request-shape']);

interface TranscriptRecord {
  type?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  timestamp?: string;
  parentUuid?: string | null;
  message?: { content?: unknown };
}

/** A prompt the user typed — not a tool result, a local command echo, a
 *  compact summary or a subagent message. */
export function isRealPrompt(rec: TranscriptRecord): boolean {
  if (rec.type !== 'user' || rec.isSidechain || rec.isMeta || rec.isCompactSummary) return false;
  const content = rec.message?.content;
  if (typeof content === 'string') return !content.trimStart().startsWith('<');
  if (!Array.isArray(content) || content.length === 0) return false;
  if (content.some(b => (b as { type?: string })?.type === 'tool_result')) return false;
  const firstText = content.find(b => (b as { type?: string })?.type === 'text') as { text?: string } | undefined;
  return !(firstText?.text ?? '').trimStart().startsWith('<');
}

function parse(line: string): TranscriptRecord | null {
  try { return JSON.parse(line) as TranscriptRecord; } catch { return null; }
}

const marker = (type: string) => `"type":"${type}"`;
const TURN_LEAD_MARKERS = [...TURN_LEAD_TYPES].map(marker);
const REQUEST_RECORD_MARKERS = [...REQUEST_RECORD_TYPES].map(marker);

/** True when the record's own `type` is in `types`. The substring gate keeps
 *  JSON.parse off lines that cannot match (most of a transcript's bytes). */
function hasTopLevelType(line: string, markers: readonly string[], types: ReadonlySet<string>): boolean {
  if (!markers.some(m => line.includes(m))) return false;
  const type = parse(line)?.type;
  return type !== undefined && types.has(type);
}

/** Incremental planner: feed it every line in order, then `finish()`. */
export function createTrimPlanner(cutoffMs: number) {
  let lineNo = 0;
  let leadStart = -1;            // start of the run of turn-lead lines just before lineNo
  let cutLine = -1;
  let firstKeptLine = -1;
  let turnsRemoved = 0;
  let turnsKept = 0;
  let oldestRemovedMs = 0;
  let firstKeptMs = 0;
  let keptHasCompactSummary = false;

  function push(line: string): void {
    const i = lineNo++;
    if (cutLine >= 0) {
      // Past the cut: count turns, spot a surviving summary. Cheap substring
      // gates keep JSON.parse off the big tool-result lines.
      if (line.includes('"isCompactSummary":true')) keptHasCompactSummary = true;
      if (line.includes('"type":"user"')) {
        const rec = parse(line);
        if (rec && isRealPrompt(rec)) turnsKept++;
      }
      return;
    }
    if (!line.includes('"type":"user"')) {
      const lead = hasTopLevelType(line, TURN_LEAD_MARKERS, TURN_LEAD_TYPES);
      if (lead) { if (leadStart < 0) leadStart = i; } else if (line.length > 0) leadStart = -1;
      return;
    }
    const rec = parse(line);
    if (!rec || !isRealPrompt(rec)) { leadStart = -1; return; }
    const ts = rec.timestamp ? Date.parse(rec.timestamp) : NaN;
    if (Number.isFinite(ts) && ts >= cutoffMs) {
      firstKeptLine = i;
      firstKeptMs = ts;
      cutLine = leadStart >= 0 ? leadStart : i;
      turnsKept = 1;
      return;
    }
    turnsRemoved++;
    if (Number.isFinite(ts) && (oldestRemovedMs === 0 || ts < oldestRemovedMs)) oldestRemovedMs = ts;
    leadStart = -1;
  }

  function finish(): TrimPlanResult {
    if (turnsRemoved === 0) return { ok: false, reason: 'nothing-older' };
    if (cutLine < 0) return { ok: false, reason: 'everything-older' };
    return { ok: true, plan: { cutLine, firstKeptLine, turnsRemoved, turnsKept, oldestRemovedMs, firstKeptMs, keptHasCompactSummary } };
  }

  return { push, finish };
}

/** Plan over lines already in memory (tests, small inputs). */
export function planTrimLines(lines: readonly string[], cutoffMs: number): TrimPlanResult {
  const planner = createTrimPlanner(cutoffMs);
  for (const line of lines) planner.push(line);
  return planner.finish();
}

async function forEachLine(filePath: string, fn: (line: string) => void | Promise<void>): Promise<void> {
  const rl = readline.createInterface({ input: fs.createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) await fn(line);
}

/** Plan a trim of the file. Streams it: the event loop keeps turning on a large transcript. */
export async function planTrim(filePath: string, cutoffMs: number): Promise<TrimPlanResult> {
  const planner = createTrimPlanner(cutoffMs);
  await forEachLine(filePath, line => planner.push(line));
  return planner.finish();
}

/** The kept part of a transcript, line by line: undefined = drop the line. */
export function keptLine(line: string, index: number, plan: Pick<TrimPlan, 'cutLine' | 'firstKeptLine'>): string | undefined {
  if (index < plan.cutLine) return undefined;
  if (index === plan.firstKeptLine) {
    const rec = parse(line);
    if (!rec) return line;
    rec.parentUuid = null;
    return JSON.stringify(rec);
  }
  if (hasTopLevelType(line, REQUEST_RECORD_MARKERS, REQUEST_RECORD_TYPES)) return undefined;
  return line;
}

export function transcriptBackupPath(ovrId: string, sessionId: string): string {
  return path.join(os.homedir(), '.claude', 'overlord', 'transcript-backups', ovrId, `${sessionId}.jsonl`);
}

/**
 * Back the transcript up, then rewrite it without the trimmed part.
 *
 * One backup per session: a new trim replaces the previous copy. The new
 * content is built beside the backup and copied over the transcript in place
 * (same inode), so the transcript watcher sees a change, not a new file. On
 * any failure the backup is copied back.
 */
export async function applyTrim(filePath: string, plan: TrimPlan, backupPath: string): Promise<{ linesKept: number }> {
  await fs.promises.mkdir(path.dirname(backupPath), { recursive: true });
  await fs.promises.copyFile(filePath, backupPath);
  const tmpPath = `${backupPath}.trimming`;
  let linesKept = 0;
  try {
    const out = fs.createWriteStream(tmpPath, { encoding: 'utf8', mode: 0o600 });
    let index = 0;
    // Read the backup, not the live file: the source cannot change under us.
    await forEachLine(backupPath, async (line) => {
      const kept = keptLine(line, index++, plan);
      if (kept === undefined) return;
      linesKept++;
      if (!out.write(kept + '\n')) await new Promise<void>(resolve => out.once('drain', resolve));
    });
    await new Promise<void>((resolve, reject) => { out.once('error', reject); out.end(resolve); });
    await fs.promises.copyFile(tmpPath, filePath);
  } catch (err) {
    await fs.promises.copyFile(backupPath, filePath).catch(() => { /* the backup stays for a manual restore */ });
    throw err;
  } finally {
    await fs.promises.rm(tmpPath, { force: true });
  }
  return { linesKept };
}
