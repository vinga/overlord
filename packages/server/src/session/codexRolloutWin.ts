import { execFile } from 'child_process';

/**
 * Windows has no lsof or /proc, so "which rollout does this Codex process
 * write" is answered the other way round: for each candidate rollout file the
 * Restart Manager (the "file in use" API) names the processes holding it open,
 * and the one whose command line carries this PTY's
 * `OVERLORD_PTY_ID="<ptyId>"` marker (see codexSession.overlordEnvArgs) owns
 * it. The holder is the native `codex.exe` TUI under the npm node shim.
 *
 * One PowerShell run per call (~1 s, C# compiled in-process); callers only
 * call when there is an unclaimed candidate file.
 */

export interface RolloutHolders {
  file: string;
  holders: { pid: number; cmd: string }[];
}

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using System.Collections.Generic;
public static class OvrRm {
  [StructLayout(LayoutKind.Sequential)] struct UP { public int pid; public System.Runtime.InteropServices.ComTypes.FILETIME t; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct INFO { public UP P; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string a; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string s; public int type; public uint st; public uint sess; [MarshalAs(UnmanagedType.Bool)] public bool r; }
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] static extern int RmStartSession(out uint h, int f, string k);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint n, string[] f, uint a, UP[] p, uint b, string[] s);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint need, ref uint n, [In, Out] INFO[] i, ref uint reasons);
  public static int[] Pids(string file) {
    uint h; var res = new List<int>();
    if (RmStartSession(out h, 0, Guid.NewGuid().ToString()) != 0) return res.ToArray();
    try {
      if (RmRegisterResources(h, 1, new[]{file}, 0, null, 0, null) != 0) return res.ToArray();
      uint need = 0, n = 0, rr = 0; int rc = RmGetList(h, out need, ref n, null, ref rr);
      if (rc == 234 && need > 0) { var arr = new INFO[need]; n = need; if (RmGetList(h, out need, ref n, arr, ref rr) == 0) for (int i = 0; i < n; i++) res.Add(arr[i].P.pid); }
    } finally { RmEndSession(h); }
    return res.ToArray();
  }
}
"@
$files = $env:OVR_ROLLOUT_FILES -split "\n" | Where-Object { $_ }
$byFile = @{}; $all = @{}
foreach ($f in $files) { $p = [OvrRm]::Pids($f); $byFile[$f] = $p; foreach ($x in $p) { $all[$x] = $true } }
$cmds = @{}
if ($all.Count -gt 0) {
  $filter = ($all.Keys | ForEach-Object { "ProcessId=$_" }) -join ' or '
  foreach ($proc in Get-CimInstance Win32_Process -Filter $filter) { $cmds[[int]$proc.ProcessId] = [string]$proc.CommandLine }
}
$out = foreach ($f in $files) {
  [pscustomobject]@{ file = $f; holders = @($byFile[$f] | ForEach-Object { [pscustomobject]@{ pid = $_; cmd = [string]$cmds[[int]$_] } }) }
}
ConvertTo-Json -InputObject @($out) -Compress -Depth 4
`;

/** UTF-16LE base64, the form `powershell -EncodedCommand` takes. */
function encodePs(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** Holders of each file (Windows only; elsewhere, or on failure, []). */
export function rolloutHoldersWin(files: string[]): Promise<RolloutHolders[]> {
  if (process.platform !== 'win32' || files.length === 0) return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePs(PS_SCRIPT)],
      { timeout: 15_000, windowsHide: true, maxBuffer: 1024 * 1024, env: { ...process.env, OVR_ROLLOUT_FILES: files.join('\n') } },
      (error, stdout) => {
        if (error) { resolve([]); return; }
        resolve(parseRolloutHolders(stdout));
      },
    );
  });
}

export function parseRolloutHolders(stdout: string): RolloutHolders[] {
  try {
    const data = JSON.parse(stdout.trim() || '[]') as unknown;
    const rows = Array.isArray(data) ? data : [data];
    return rows
      .filter((r): r is { file: string; holders?: unknown } => !!r && typeof (r as { file?: unknown }).file === 'string')
      .map((r) => ({
        file: r.file,
        holders: (Array.isArray(r.holders) ? r.holders : r.holders ? [r.holders] : [])
          .filter((h): h is { pid: number; cmd?: string } => !!h && typeof (h as { pid?: unknown }).pid === 'number')
          .map((h) => ({ pid: h.pid, cmd: typeof h.cmd === 'string' ? h.cmd : '' })),
      }));
  } catch {
    return [];
  }
}

/** The file held by a process whose command line carries `ptyId`'s marker. */
export function matchRolloutByMarker(rows: RolloutHolders[], ptyId: string): string | null {
  const id = ptyId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // As written on the command line: OVERLORD_PTY_ID="id" or, quoted, OVERLORD_PTY_ID=\"id\".
  const marker = new RegExp(`OVERLORD_PTY_ID=\\\\?"?${id}(?![\\w.-])`);
  const hits = rows.filter((r) => r.holders.some((h) => marker.test(h.cmd)));
  return hits.length === 1 ? hits[0].file : null;
}
