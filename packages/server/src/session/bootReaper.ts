import * as os from 'os';
import { isPidAlive, livePtyHeartbeatAt, readLivePtyEntries } from './liveAtShutdownStore.js';
import { isOverlordPtyProcess, judgeWindowsOrphan, killProcessTree, queryWindowsProcesses } from '../pty/processTree.js';

/**
 * Kill PTY children left behind by a previous server instance.
 *
 * `shutdown()` kills the live PTY set on SIGTERM/SIGINT/SIGHUP, but a `kill -9`,
 * a crash, a machine reboot, or the restart script's 2s SIGKILL escalation skips
 * it entirely. Those children are reparented to init and keep running with their
 * whole MCP subtree. Worse, `consumeLivePtyFallback` refuses the heartbeat while
 * any recorded pid is alive, so the sessions are never auto-resumed either — the
 * work is simply stranded.
 *
 * Running this BEFORE the live-set consume fixes both halves: the orphans die,
 * and the fallback's "every recorded pid is dead" precondition then holds, so the
 * same sessions resume normally.
 *
 * Every candidate is identity-checked (`___OVR:` marker plus sid or age) before
 * being signalled — a recorded pid can belong to an unrelated process after a
 * reboot. Bridge and user-launched Claude processes are never in the heartbeat
 * and never carry the marker, so they are not reachable from here.
 *
 * `keepPids`: sessions the PTY host still runs (persistentPtys) — alive on
 * purpose, never reaped.
 *
 * Disable with `OVERLORD_BOOT_REAP=0`.
 *
 * Windows has no `ps`: there `reapPreviousInstanceWindows` does this, earlier in boot.
 */
export function reapPreviousInstance(keepPids: ReadonlySet<number> = new Set()): number {
  if (process.platform === 'win32' || isDisabled()) return 0;

  const entries = readLivePtyEntries();
  if (entries.length === 0) return 0;

  let reaped = 0;
  for (const entry of entries) {
    if (!entry.pid || entry.pid <= 1 || entry.pid === process.pid) continue;
    // Still running in the PTY host: not an orphan, the server just restarted.
    if (keepPids.has(entry.pid)) continue;
    if (!isOverlordPtyProcess(entry.pid, entry.sessionId)) continue;
    killProcessTree(entry.pid);
    reaped++;
    console.log(
      `[boot-reap] killed orphan pid=${entry.pid} session=${entry.sessionId.slice(0, 8)} ovr=${entry.ovrId}`,
    );
  }

  if (reaped > 0) {
    console.log(`[boot-reap] killed ${reaped} orphan(s) from a previous instance`);
  }
  return reaped;
}

function isDisabled(): boolean {
  const flag = process.env.OVERLORD_BOOT_REAP;
  if (flag !== '0' && flag !== 'false') return false;
  console.log('[boot-reap] disabled via OVERLORD_BOOT_REAP');
  return true;
}

/** Longest wait for sessions that close by themselves. Measured: 3-12 s. */
const WINDOWS_CLOSE_WAIT_MS = 15_000;

/**
 * The Windows reaper. Terminals of a killed server close by themselves there, but
 * only after 3-12 s; a server started within that time found them alive and dropped
 * the whole resume set. So: kill the ones that are ours for certain, wait for the
 * rest. Costs nothing when no recorded pid is alive (every normal restart).
 *
 * Returns the pids that belong to another program by now: their sessions are over,
 * see `consumeLivePtyFallback`.
 */
export async function reapPreviousInstanceWindows(
  opts: { waitMs?: number; query?: typeof queryWindowsProcesses; keepPids?: ReadonlySet<number> } = {},
): Promise<{ reaped: number; recycled: Set<number> }> {
  const result = { reaped: 0, recycled: new Set<number>() };
  if (isDisabled()) return result;
  const writtenAt = livePtyHeartbeatAt();
  // Written before this computer start: every process it names is gone.
  if (writtenAt === null || writtenAt < Date.now() - os.uptime() * 1000) return result;
  const alive = [...new Set(readLivePtyEntries().map(e => e.pid))].filter(p => p > 1 && p !== process.pid && !opts.keepPids?.has(p) && isPidAlive(p));
  if (alive.length === 0) return result;

  let waitFor = alive;
  try {
    const found = await (opts.query ?? queryWindowsProcesses)(alive);
    waitFor = [];
    for (const pid of alive) {
      const p = found.get(pid);
      if (!p) { waitFor.push(pid); continue; } // gone meanwhile, or unreadable
      const verdict = judgeWindowsOrphan(p, writtenAt);
      if (verdict === 'recycled') { result.recycled.add(pid); continue; }
      if (verdict === 'owned') {
        console.warn(`[boot-reap] pid=${pid} still belongs to a running server — left alone`);
        continue;
      }
      if (verdict === 'kill') {
        killProcessTree(pid);
        result.reaped++;
        console.log(`[boot-reap] killed orphan pid=${pid}`);
      }
      waitFor.push(pid);
    }
  } catch (err) {
    console.warn('[boot-reap] cannot read the processes, only waiting:', (err as Error).message.split('\n')[0]);
  }

  const started = Date.now();
  const end = started + (opts.waitMs ?? WINDOWS_CLOSE_WAIT_MS);
  while (waitFor.some(isPidAlive) && Date.now() < end) await new Promise(r => setTimeout(r, 200));
  const left = waitFor.filter(isPidAlive);
  console.log(`[boot-reap] waited ${Date.now() - started}ms for ${waitFor.length} old session process(es), ${left.length} still alive`);
  return result;
}
