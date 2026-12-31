import { execFile, execSync } from 'child_process';
import { promisify } from 'util';

/**
 * Whole-subtree process termination.
 *
 * The old kill sequence was `pkill -P <pid>` followed by `kill -9 <pid>` — one
 * level deep. Real MCP servers sit two or three levels below the Claude
 * process, e.g.
 *
 *   claude → `npm exec chrome-devtools-mcp` → `chrome-devtools-mcp` → node
 *
 * so `pkill -P` only reached the `npm exec` wrapper; the actual server was
 * reparented to init and survived. Servers that exit on stdin EOF cleaned
 * themselves up, but any server holding an open handle (a spawned browser, a
 * listening socket) leaked for the lifetime of the machine.
 */

/** One `ps` snapshot → pid → children map. A single spawn instead of one
 *  `pgrep -P` per node; the tree walk then runs in memory. */
function readChildMap(): Map<number, number[]> {
  const map = new Map<number, number[]>();
  let raw: string;
  try {
    raw = execSync('ps -axo pid,ppid', { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return map;
  }
  for (const line of raw.split('\n').slice(1)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const kids = map.get(ppid);
    if (kids) kids.push(pid);
    else map.set(ppid, [pid]);
  }
  return map;
}

/** Every descendant of `pid`, breadth-first (shallowest first). Excludes `pid`
 *  itself and never returns this server's own pid. */
export function collectDescendants(pid: number, childMap?: Map<number, number[]>): number[] {
  if (!pid || pid <= 1) return [];
  const map = childMap ?? readChildMap();
  const out: number[] = [];
  const seen = new Set<number>([pid]);
  let frontier = [pid];
  // Depth cap is a cycle guard only — a real MCP chain is 3 levels.
  for (let depth = 0; depth < 12 && frontier.length; depth++) {
    const next: number[] = [];
    for (const parent of frontier) {
      for (const child of map.get(parent) ?? []) {
        if (child <= 1 || child === process.pid || seen.has(child)) continue;
        seen.add(child);
        out.push(child);
        next.push(child);
      }
    }
    frontier = next;
  }
  return out;
}

/** Marker every Overlord-spawned PTY session carries in its `--name` flag. */
const OVR_MARKER = '___OVR:';

/** Full command line of a pid, or '' when it is gone. */
export function readCommandLine(pid: number): string {
  if (!pid || pid <= 1) return '';
  try {
    return execSync(`ps -o command= -p ${pid}`, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

/**
 * Is `pid` still the Overlord PTY child that was recorded under `sessionId`?
 *
 * Pid-reuse guard for the boot reaper: after a reboot a recorded pid can belong
 * to something entirely unrelated, and killing it would be a stranger's process.
 * Both conditions must hold — the `___OVR:` marker (bridge and user-launched
 * Claude processes never carry it) and the recorded sessionId somewhere in the
 * command line, which for a resumed session is its `--resume <sid>` argument.
 */
export function isOverlordPtyProcess(pid: number, sessionId: string): boolean {
  const cmd = readCommandLine(pid);
  if (!cmd || !cmd.includes(OVR_MARKER)) return false;
  if (sessionId && cmd.includes(sessionId)) return true;
  // The recorded sid is the lineage's CURRENT sid, while the process was
  // spawned with `--resume <older sid>` — after a /clear or a compaction the
  // two diverge and the cmdline match fails. Fall back to age: a process that
  // predates this server cannot be a pid this boot handed to someone new.
  return startedBefore(pid, process.pid);
}

/** True when `pid` started strictly before `refPid`. Both timestamps come from
 *  one `ps` call so they are read against the same clock. */
export function startedBefore(pid: number, refPid: number): boolean {
  let raw: string;
  try {
    raw = execSync(`ps -o pid=,lstart= -p ${pid},${refPid}`, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return false;
  }
  const started = new Map<number, number>();
  for (const line of raw.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!m) continue;
    const ts = Date.parse(m[2].trim());
    if (!Number.isNaN(ts)) started.set(Number(m[1]), ts);
  }
  const a = started.get(pid);
  const b = started.get(refPid);
  if (a === undefined || b === undefined) return false;
  return a < b;
}

/** What Windows tells about a process. Times are epoch ms. */
export interface WindowsProcess {
  startedAt: number;
  commandLine: string;
  /** Start time of the process that spawned it; null when that one is gone. */
  parentStartedAt: number | null;
}

/** Look up several pids in one PowerShell run. Pids that are gone are left out;
 *  rejects when Windows cannot be asked. */
export async function queryWindowsProcesses(pids: number[]): Promise<Map<number, WindowsProcess>> {
  const wanted = pids.filter(p => Number.isInteger(p) && p > 1);
  if (wanted.length === 0) return new Map();
  const script = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$ms={param($d) if($d){([DateTimeOffset]$d).ToUnixTimeMilliseconds()}else{0}}
$all=@{}; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,CommandLine | ForEach-Object { $all[[int]$_.ProcessId]=$_ }
foreach($id in @(${wanted.join(',')})){ $p=$all[$id]; if($p){ $q=$all[[int]$p.ParentProcessId]; $pt=0; if($q){$pt=& $ms $q.CreationDate}
$c=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$p.CommandLine)); [Console]::Out.WriteLine("$id|$(& $ms $p.CreationDate)|$pt|$c") } }`;
  const { stdout } = await promisify(execFile)(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { encoding: 'utf8', timeout: 15_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
  );
  const out = new Map<number, WindowsProcess>();
  for (const line of stdout.split('\n')) {
    const [pid, started, parent, cmd] = line.trim().split('|');
    if (cmd === undefined || !Number(pid)) continue;
    out.set(Number(pid), {
      startedAt: Number(started),
      parentStartedAt: Number(parent) || null,
      commandLine: Buffer.from(cmd, 'base64').toString('utf8'),
    });
  }
  return out;
}

export type OrphanVerdict = 'kill' | 'recycled' | 'owned' | 'wait';

/**
 * What to do with a live pid of the previous server's heartbeat, last written at
 * `writtenAtMs` (the server was alive then, so its PTYs had started by then).
 * - `recycled`: started after that, so the number belongs to another program now.
 * - `owned`: the process that spawned it still runs. A second server was started by
 *   mistake; its sessions are not orphans.
 * - `kill`: carries our marker.
 * - `wait`: ours by the record, but unmarked (Codex, Antigravity) or unreadable.
 */
export function judgeWindowsOrphan(p: WindowsProcess, writtenAtMs: number): OrphanVerdict {
  if (!p.startedAt) return 'wait';
  if (p.startedAt > writtenAtMs + 2_000) return 'recycled';
  if (p.parentStartedAt !== null && p.parentStartedAt <= p.startedAt) return 'owned';
  return p.commandLine.includes(OVR_MARKER) ? 'kill' : 'wait';
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try { process.kill(pid, sig); } catch { /* already gone */ }
}

/**
 * Kill `pid` and everything below it.
 *
 * Descendants are snapshotted BEFORE the root dies — once the root is gone the
 * ppid links are rewritten to 1 and the tree is unrecoverable. Descendants get
 * SIGTERM first (an MCP server can flush and close its own children), the root
 * is SIGKILLed immediately, and any survivor is SIGKILLed after `graceMs`.
 *
 * The escalation runs on a timer, so this function never blocks the event loop.
 */
export function killProcessTree(pid: number, graceMs = 400): void {
  if (!pid || pid <= 1 || pid === process.pid) return;

  if (process.platform === 'win32') {
    // taskkill /T already walks the whole tree.
    try { execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' }); } catch { /* already gone */ }
    return;
  }

  const descendants = collectDescendants(pid);

  // Deepest-first: give the leaf server a TERM before its wrapper disappears.
  for (const child of [...descendants].reverse()) signal(child, 'SIGTERM');
  signal(pid, 'SIGKILL');

  // A pty-spawned Claude is its own session leader (setsid), so pgid === pid and
  // the group sweep is confined to this session. When pgid differs the process
  // shares a group with someone else's shell — never signal that group.
  let pgid = 0;
  try {
    pgid = Number(
      execSync(`ps -o pgid= -p ${pid}`, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(),
    );
  } catch { /* process already reaped */ }

  if (descendants.length === 0 && (!pgid || pgid !== pid)) return;

  setTimeout(() => {
    for (const child of [...descendants].reverse()) signal(child, 'SIGKILL');
    if (pgid === pid) {
      // Catches anything that forked out of the snapshotted tree in between.
      try { process.kill(-pgid, 'SIGKILL'); } catch { /* group gone */ }
    }
  }, graceMs).unref();
}
