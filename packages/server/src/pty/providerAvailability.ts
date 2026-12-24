import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import type { ManagedProvider } from '../types.js';

/**
 * Which agent CLIs (claude, codex, opencode, agy) are installed, and where.
 *
 * Looked up on the server's PATH, then in npm's global bin folder and a few
 * known install folders: the server's PATH can predate an install (a global
 * `npm i -g` lands in `%APPDATA%\npm` / `<prefix>/bin`). Cached; refreshed only
 * on request (`GET /api/providers?refresh=1`) and after an install from the UI.
 * No timer.
 */

export type CliProvider = 'claude' | ManagedProvider;
export const CLI_PROVIDERS: readonly CliProvider[] = ['claude', 'codex', 'opencode', 'antigravity'];

export interface ProviderInfo {
  installed: boolean;
  /** Absolute path of the executable, when found. */
  path?: string;
  label: string;
  /** One-click install command (npm), when there is a reliable one. */
  installCmd?: string;
  /** Where to read how to install it, when there is no one-click command. */
  docsUrl?: string;
  /** Short manual-install hint for providers without installCmd. */
  installHint?: string;
}

export interface ProviderAvailability {
  providers: Record<CliProvider, ProviderInfo>;
  npmAvailable: boolean;
}

interface ProviderSpec {
  bin: string;
  label: string;
  installCmd?: string;
  docsUrl?: string;
  installHint?: string;
  extraDirs: (env: NodeJS.ProcessEnv, home: string) => string[];
}

const SPECS: Record<CliProvider, ProviderSpec> = {
  claude: {
    bin: 'claude',
    label: 'Claude Code',
    docsUrl: 'https://docs.claude.com/en/docs/claude-code/setup',
    installHint: 'Install Claude Code and make sure `claude` is on PATH.',
    extraDirs: (_env, home) => [path.join(home, '.local', 'bin')],
  },
  codex: {
    bin: 'codex',
    label: 'Codex',
    installCmd: 'npm i -g @openai/codex',
    extraDirs: () => [],
  },
  opencode: {
    bin: 'opencode',
    label: 'OpenCode',
    installCmd: 'npm i -g opencode-ai',
    extraDirs: (_env, home) => [path.join(home, '.opencode', 'bin')],
  },
  antigravity: {
    bin: 'agy',
    label: 'Antigravity',
    installHint: 'Install the Antigravity CLI and make sure `agy` is on PATH.',
    extraDirs: (env) => (env.LOCALAPPDATA ? [path.win32.join(env.LOCALAPPDATA, 'agy', 'bin')] : []),
  },
};

export interface ResolveEnv {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
  /** npm's global bin folder, or undefined when npm is absent. */
  npmGlobalBin?: string;
  isFile: (p: string) => boolean;
}

function defaultIsFile(p: string): boolean {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

let npmBinCache: { value: string | undefined } | undefined;

/** npm's global bin folder. `npm prefix -g` once (cached), with the default
 *  location as fallback when npm cannot be run. */
function npmGlobalBin(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | undefined {
  if (npmBinCache) return npmBinCache.value;
  let value: string | undefined;
  try {
    const prefix = execSync('npm prefix -g', { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
    if (prefix) value = platform === 'win32' ? prefix : path.join(prefix, 'bin');
  } catch { /* npm missing or broken */ }
  if (!value && platform === 'win32' && env.APPDATA) value = path.win32.join(env.APPDATA, 'npm');
  npmBinCache = { value };
  return value;
}

function searchDirs(spec: ProviderSpec | undefined, r: ResolveEnv): string[] {
  const sep = r.platform === 'win32' ? ';' : ':';
  const dirs = (r.env.PATH ?? r.env.Path ?? '').split(sep).filter(Boolean);
  if (r.npmGlobalBin) dirs.push(r.npmGlobalBin);
  if (spec) dirs.push(...spec.extraDirs(r.env, r.home));
  return [...new Set(dirs)];
}

/** First file named `bin` (with `.exe`/`.cmd` on Windows) in the search dirs. Pure given `r`. */
export function findBinary(bin: string, r: ResolveEnv, spec?: ProviderSpec): string | undefined {
  const exts = r.platform === 'win32' ? ['.exe', '.cmd'] : [''];
  const join = r.platform === 'win32' ? path.win32.join : path.posix.join;
  for (const dir of searchDirs(spec, r)) {
    for (const ext of exts) {
      const candidate = join(dir, bin + ext);
      if (r.isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function liveResolveEnv(): ResolveEnv {
  return {
    platform: process.platform,
    env: process.env,
    home: os.homedir(),
    npmGlobalBin: npmGlobalBin(process.platform, process.env),
    isFile: defaultIsFile,
  };
}

let cache: ProviderAvailability | undefined;

export function computeProviderAvailability(r: ResolveEnv): ProviderAvailability {
  const providers = {} as Record<CliProvider, ProviderInfo>;
  for (const p of CLI_PROVIDERS) {
    const spec = SPECS[p];
    const found = findBinary(spec.bin, r, spec);
    providers[p] = {
      installed: !!found,
      ...(found ? { path: found } : {}),
      label: spec.label,
      ...(spec.installCmd ? { installCmd: spec.installCmd } : {}),
      ...(spec.docsUrl ? { docsUrl: spec.docsUrl } : {}),
      ...(spec.installHint ? { installHint: spec.installHint } : {}),
    };
  }
  return { providers, npmAvailable: !!findBinary('npm', r) };
}

export function getProviderAvailability(refresh = false): ProviderAvailability {
  if (refresh) invalidateProviderAvailability();
  if (!cache) {
    cache = computeProviderAvailability(liveResolveEnv());
    const summary = CLI_PROVIDERS.map((p) => `${p}=${cache!.providers[p].path ?? 'missing'}`).join(' ');
    console.log(`[providers] ${summary} npm=${cache.npmAvailable ? 'yes' : 'no'}`);
  }
  return cache;
}

export function invalidateProviderAvailability(): void {
  cache = undefined;
  npmBinCache = undefined;
}

/** Absolute path of a provider's CLI, or null when it is not installed. */
export function resolveProviderBinary(p: CliProvider): string | null {
  return getProviderAvailability().providers[p]?.path ?? null;
}

/** Bare executable names Overlord passes to PtyManager.spawn for each provider. */
const BARE_BIN_TO_PROVIDER: Record<string, CliProvider> = {
  claude: 'claude',
  codex: 'codex',
  opencode: 'opencode',
  agy: 'antigravity',
};

/** A bare provider name (`codex`, `agy`, …) → its resolved path; anything else unchanged. */
export function resolveExecutable(executable: string): string {
  const provider = BARE_BIN_TO_PROVIDER[executable];
  if (!provider) return executable;
  return resolveProviderBinary(provider) ?? executable;
}

export function providerLabel(p: CliProvider): string {
  return SPECS[p].label;
}

export function providerInstallCmd(p: CliProvider): string | undefined {
  return SPECS[p].installCmd;
}

export class ProviderMissingError extends Error {
  readonly code = 'provider-missing';
  constructor(readonly provider: CliProvider) {
    super(`${SPECS[provider].label} CLI is not installed`);
  }
}

/**
 * How to launch `file` with `args` through node-pty. On Windows an npm `.cmd`
 * shim cannot be the process image of a ConPTY, so it runs as `node <script>`
 * when the shim names its script (the usual npm shim), else through
 * `cmd.exe /d /s /c`. Everything else launches as is.
 */
export function ptyLaunchSpec(
  file: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  readFile: (p: string) => string = (p) => fs.readFileSync(p, 'utf8'),
  nodeExe: string = process.execPath,
  comspec: string = process.env.COMSPEC || 'cmd.exe',
): { file: string; args: string[] } {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(file)) return { file, args };
  try {
    const script = npmShimScript(file, readFile(file));
    if (script) return { file: nodeExe, args: [script, ...args] };
  } catch { /* unreadable shim — use cmd.exe */ }
  return { file: comspec, args: ['/d', '/s', '/c', file, ...args] };
}

/** The JS entry an npm-generated `.cmd` shim runs (`"%dp0%\node_modules\…\x.js"`), if it is one. */
export function npmShimScript(shimPath: string, content: string): string | undefined {
  const m = content.match(/"%~?dp0%?\\([^"%]+\.(?:c|m)?js)"/i);
  if (!m) return undefined;
  return path.win32.join(path.win32.dirname(shimPath), m[1]);
}
