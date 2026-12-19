import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

// <repo>/bin, from packages/server/{src,dist}/pty/ — both are four levels deep.
export const OVR_BIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'bin');

/** Puts `binDir` first on the env's PATH so `ovr`, `ovr-watch` and the `say`
 *  shim resolve in every session without a per-machine install. On Windows the
 *  key is usually `Path`; the existing key is reused whatever its case. */
export function withOvrBinOnPath(env: Record<string, string>, binDir = OVR_BIN_DIR, platform = process.platform): Record<string, string> {
  if (!fs.existsSync(binDir)) return env;
  const win = platform === 'win32';
  const key = (win ? Object.keys(env).find(k => k.toUpperCase() === 'PATH') : undefined) ?? 'PATH';
  const sep = win ? ';' : ':';
  const norm = (p: string) => (win ? p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : p.replace(/\/+$/, ''));
  const parts = (env[key] ?? '').split(sep).filter(p => p && norm(p) !== norm(binDir));
  env[key] = [binDir, ...parts].join(sep);
  return env;
}
