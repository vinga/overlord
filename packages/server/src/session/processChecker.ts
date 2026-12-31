import { exec, execFile } from 'child_process';

const LIST_TIMEOUT_MS = 60_000;

export class ProcessChecker {
  private intervalHandle: NodeJS.Timeout | null = null;

  /** One listing at a time: on a loaded machine `tasklist` takes longer than the
   *  interval, and overlapping calls piled up by the dozen and slowed it further. */
  start(callback: (pids: Set<number>) => void, intervalMs = 5000): void {
    let running = false;
    const run = () => {
      if (running) return;
      running = true;
      if (process.platform === 'win32') {
        // No shell: the timeout must kill tasklist itself, not a cmd around it.
        execFile('tasklist', ['/fo', 'csv', '/nh'], { timeout: LIST_TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
          running = false;
          if (err) return;
          const pids = new Set<number>();
          for (const line of stdout.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const cols = trimmed.split(',');
            if (cols.length < 2) continue;
            const pid = parseInt(cols[1].replace(/"/g, '').trim(), 10);
            if (!isNaN(pid)) pids.add(pid);
          }
          callback(pids);
        });
      } else {
        exec('ps -e -o pid=', { timeout: LIST_TIMEOUT_MS }, (err, stdout) => {
          running = false;
          if (err) return;
          const pids = new Set<number>();
          for (const line of stdout.split('\n')) {
            const pid = parseInt(line.trim(), 10);
            if (!isNaN(pid)) pids.add(pid);
          }
          callback(pids);
        });
      }
    };

    run();
    this.intervalHandle = setInterval(run, intervalMs);
  }

  stop(): void {
    if (this.intervalHandle !== null) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }
}
