import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';

export const isWindows = process.platform === 'win32';

/** Windows lets only admins (or Developer Mode) create symlinks to files. */
export const canLinkFiles = ((): boolean => {
  if (!isWindows) return true;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-link-'));
  try {
    fs.writeFileSync(path.join(dir, 'a'), '');
    fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'b'));
    return true;
  } catch { return false; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})();

/** A junction needs no privilege, and realpath resolves it like a symlink. */
export function linkDir(target: string, link: string): void {
  fs.symlinkSync(isWindows ? path.resolve(target) : target, link, isWindows ? 'junction' : 'dir');
}

export function linkFile(target: string, link: string): void {
  if (canLinkFiles) fs.symlinkSync(target, link);
}

/** Run one of bin/'s bash scripts with a clean environment: nothing of the Overlord
 *  session the tests may run in. Windows cannot start a script by its shebang. */
export function spawnScript(script: string, args: string[], env: Record<string, string>): ChildProcessWithoutNullStreams {
  const base: Record<string, string> = {};
  for (const k of isWindows ? ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'PATHEXT'] : ['PATH']) {
    if (process.env[k]) base[k] = process.env[k]!;
  }
  return isWindows
    ? spawn('bash', [script.replace(/\\/g, '/'), ...args], { env: { ...base, ...env } })
    : spawn(script, args, { env: { ...base, ...env } });
}
