import { describe, expect, it } from 'vitest';
import { computeProviderAvailability, findBinary, npmShimScript, ptyLaunchSpec, type ResolveEnv } from '../pty/providerAvailability.js';

function winEnv(files: string[], extra: Partial<ResolveEnv> = {}): ResolveEnv {
  const set = new Set(files.map((f) => f.toLowerCase()));
  return {
    platform: 'win32',
    env: { PATH: 'C:\\Windows;C:\\Tools', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
    home: 'C:\\Users\\u',
    npmGlobalBin: 'C:\\Users\\u\\AppData\\Roaming\\npm',
    isFile: (p) => set.has(p.toLowerCase()),
    ...extra,
  };
}

describe('findBinary', () => {
  it('finds a .cmd shim in npm\'s global bin even when PATH lacks it', () => {
    const r = winEnv(['C:\\Users\\u\\AppData\\Roaming\\npm\\codex.cmd']);
    expect(findBinary('codex', r)).toBe('C:\\Users\\u\\AppData\\Roaming\\npm\\codex.cmd');
  });

  it('prefers .exe over .cmd in the same folder, and PATH order over later folders', () => {
    const r = winEnv(['C:\\Tools\\codex.cmd', 'C:\\Tools\\codex.exe', 'C:\\Users\\u\\AppData\\Roaming\\npm\\codex.cmd']);
    expect(findBinary('codex', r)).toBe('C:\\Tools\\codex.exe');
  });

  it('returns undefined when nothing matches', () => {
    expect(findBinary('codex', winEnv([]))).toBeUndefined();
  });

  it('uses bare names and : separators off Windows', () => {
    const r: ResolveEnv = {
      platform: 'darwin', env: { PATH: '/usr/bin:/opt/homebrew/bin' }, home: '/Users/u', npmGlobalBin: undefined,
      isFile: (p) => p === '/opt/homebrew/bin/codex',
    };
    expect(findBinary('codex', r)).toBe('/opt/homebrew/bin/codex');
  });
});

describe('computeProviderAvailability', () => {
  it('reports each provider, its install command and npm', () => {
    const r = winEnv([
      'C:\\Users\\u\\.local\\bin\\claude.exe',
      'C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe',
      'C:\\Users\\u\\AppData\\Roaming\\npm\\npm.cmd',
    ]);
    const a = computeProviderAvailability(r);
    expect(a.npmAvailable).toBe(true);
    expect(a.providers.claude.installed).toBe(true);
    expect(a.providers.antigravity.path).toBe('C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe');
    expect(a.providers.codex).toMatchObject({ installed: false, label: 'Codex', installCmd: 'npm i -g @openai/codex' });
    expect(a.providers.codex.path).toBeUndefined();
    expect(a.providers.opencode.installCmd).toBe('npm i -g opencode-ai');
    expect(a.providers.antigravity.installCmd).toBeUndefined();
  });

  it('npmAvailable is false without npm', () => {
    expect(computeProviderAvailability(winEnv([])).npmAvailable).toBe(false);
  });
});

const NPM_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*
`;

describe('ptyLaunchSpec', () => {
  it('runs an npm .cmd shim as node <script> on Windows', () => {
    const spec = ptyLaunchSpec('C:\\npm\\codex.cmd', ['-c', 'x="y"'], 'win32', () => NPM_SHIM, 'C:\\node\\node.exe');
    expect(spec).toEqual({ file: 'C:\\node\\node.exe', args: ['C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js', '-c', 'x="y"'] });
  });

  it('falls back to cmd.exe for a .cmd it cannot read as an npm shim', () => {
    const spec = ptyLaunchSpec('C:\\x\\tool.cmd', ['a'], 'win32', () => '@echo hi', 'node.exe', 'C:\\Windows\\cmd.exe');
    expect(spec).toEqual({ file: 'C:\\Windows\\cmd.exe', args: ['/d', '/s', '/c', 'C:\\x\\tool.cmd', 'a'] });
  });

  it('leaves .exe files and non-Windows hosts alone', () => {
    expect(ptyLaunchSpec('C:\\x\\agy.exe', ['a'], 'win32')).toEqual({ file: 'C:\\x\\agy.exe', args: ['a'] });
    expect(ptyLaunchSpec('/usr/bin/codex.cmd', ['a'], 'linux')).toEqual({ file: '/usr/bin/codex.cmd', args: ['a'] });
  });
});

describe('npmShimScript', () => {
  it('also reads the older %~dp0 shim form', () => {
    expect(npmShimScript('C:\\npm\\x.cmd', '"%~dp0\\node_modules\\x\\cli.js" %*')).toBe('C:\\npm\\node_modules\\x\\cli.js');
  });
});
