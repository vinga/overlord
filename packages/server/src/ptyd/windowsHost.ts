import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { hostMainEntry, overlordDir } from './protocol.js';

/** One command line from separate arguments (none holds a quote or ends in a backslash). */
export function commandLine(args: string[]): string {
  return args.map(a => `"${a}"`).join(' ');
}

/**
 * Start the PTY host through the WMI service. A restart on Windows kills the
 * server's whole process tree (`taskkill /T`), a detached child included; a
 * process WMI created is not in that tree. WMI passes no environment, so it goes
 * through a file in the user's profile that the host deletes as it reads it.
 */
export async function startWindowsHost(env: NodeJS.ProcessEnv, logFile: string): Promise<{ pid: number; envFile: string }> {
  const dir = overlordDir();
  fs.mkdirSync(dir, { recursive: true });
  const envFile = path.join(dir, `ptyd-env-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(envFile, JSON.stringify(env), { mode: 0o600 });
  // ShowWindow 0: no console window.
  const script = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$s=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}
$r=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$env:OVR_CMDLINE;CurrentDirectory=$env:OVR_CWD;ProcessStartupInformation=$s}
if($r.ReturnValue -ne 0){ throw "Win32_Process.Create returned $($r.ReturnValue)" }
[Console]::Out.Write($r.ProcessId)`;
  try {
    const { stdout } = await promisify(execFile)(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      {
        encoding: 'utf8', timeout: 20_000, windowsHide: true,
        env: {
          ...process.env,
          OVR_CMDLINE: commandLine([process.execPath, ...process.execArgv, hostMainEntry(), envFile, logFile]),
          OVR_CWD: process.cwd(),
        },
      },
    );
    return { pid: Number(stdout.trim()) || 0, envFile };
  } catch (err) {
    fs.rmSync(envFile, { force: true });
    throw err;
  }
}
