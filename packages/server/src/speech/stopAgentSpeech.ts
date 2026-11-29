import { execFile } from 'child_process';
import { globalSettingsStore } from '../session/globalSettingsStore.js';
import { collectDescendants } from '../pty/processTree.js';

/** Real `say` processes as `ps` shows them: started by path or by bare name.
 *  The shim itself runs as `bash …/say`, so it does not match and survives to
 *  post the cut-off text to the conversation. */
export const REAL_SAY_PATTERN = '^(/usr/bin/)?say( |$)';

/** Kill every running macOS `say`: muting cuts speech off mid-sentence. */
export function stopRunningSay(run: typeof execFile = execFile): void {
  if (process.platform !== 'darwin') return;
  run('pkill', ['-f', REAL_SAY_PATTERN], () => { /* exit 1 = none running */ });
}

/** From `ps -o pid=,args=` lines, the pids of real `say` processes. */
export function pickSayPids(psOutput: string): number[] {
  const re = new RegExp(REAL_SAY_PATTERN);
  const out: number[] = [];
  for (const line of psOutput.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (m && re.test(m[2])) out.push(Number(m[1]));
  }
  return out;
}

/** Kill the real `say` processes under `pid` (one session's process tree). */
export function stopSayUnder(pid: number): void {
  if (process.platform !== 'darwin') return;
  const kids = collectDescendants(pid);
  if (kids.length === 0) return;
  execFile('ps', ['-o', 'pid=,args=', '-p', kids.join(',')], (_err, out) => {
    for (const p of pickSayPids(String(out ?? ''))) {
      try { process.kill(p, 'SIGTERM'); } catch { /* gone */ }
    }
  });
}

/** Muting (from any path: REST, WS, CLI) stops speech already in progress. */
export function installStopSpeechOnMute(): () => void {
  return globalSettingsStore.onChange((next, prev) => {
    if (next.agentSpeechMuted && !prev.agentSpeechMuted) stopRunningSay();
  });
}
