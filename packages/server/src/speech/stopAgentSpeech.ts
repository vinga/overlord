import { execFile } from 'child_process';
import { globalSettingsStore } from '../session/globalSettingsStore.js';

/** Real `say` processes as `ps` shows them: started by path or by bare name.
 *  The shim itself runs as `bash …/say`, so it does not match and survives to
 *  post the cut-off text to the conversation. */
export const REAL_SAY_PATTERN = '^(/usr/bin/)?say( |$)';

/** Kill every running macOS `say`: muting cuts speech off mid-sentence. */
export function stopRunningSay(run: typeof execFile = execFile): void {
  if (process.platform !== 'darwin') return;
  run('pkill', ['-f', REAL_SAY_PATTERN], () => { /* exit 1 = none running */ });
}

/** Muting (from any path: REST, WS, CLI) stops speech already in progress. */
export function installStopSpeechOnMute(): () => void {
  return globalSettingsStore.onChange((next, prev) => {
    if (next.agentSpeechMuted && !prev.agentSpeechMuted) stopRunningSay();
  });
}
