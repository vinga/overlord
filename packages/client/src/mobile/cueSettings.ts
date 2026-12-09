/** How a spoken send / cancel is confirmed on this phone. Per device: a
 *  laptop and a phone want different things. */
export interface CueSettings { sound: boolean; vibrate: boolean }

const SOUND_KEY = 'overlord:mobileCueSound';
const VIBRATE_KEY = 'overlord:mobileCueVibrate';
const DEBUG_KEY = 'overlord:mobileVoiceDebug';

/** The test readout under the listening bar. On until switched off. */
export function readVoiceDebug(): boolean {
  try { return localStorage.getItem(DEBUG_KEY) !== '0'; } catch { return true; }
}

export function writeVoiceDebug(on: boolean): void {
  try { localStorage.setItem(DEBUG_KEY, on ? '1' : '0'); } catch { /* private mode */ }
}

/** Both on unless switched off. */
export function readCueSettings(): CueSettings {
  try {
    return { sound: localStorage.getItem(SOUND_KEY) !== '0', vibrate: localStorage.getItem(VIBRATE_KEY) !== '0' };
  } catch {
    return { sound: true, vibrate: true };
  }
}

export function writeCueSettings(next: CueSettings): void {
  try {
    localStorage.setItem(SOUND_KEY, next.sound ? '1' : '0');
    localStorage.setItem(VIBRATE_KEY, next.vibrate ? '1' : '0');
  } catch { /* private mode */ }
}
