import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';

// Keep checks bounded even if a large tool result lands during submission.
const MAX_READ = 512 * 1024;
const normalize = (text: string) => text.replace(/\r\n?/g, '\n').trim();

function matches(line: string, expected: string, since: number, requireTime: boolean): boolean {
  try {
    const { timestamp, type, payload } = JSON.parse(line);
    const time = Date.parse(timestamp);
    if (Number.isFinite(time) ? time < since : requireTime) return false;
    if (type !== 'response_item' || payload?.type !== 'message' || payload.role !== 'user') return false;
    const content = payload.content;
    const value = typeof content === 'string' ? content : content
      .filter((block: { type: string }) => block.type === 'input_text' || block.type === 'text')
      .map((block: { text: string }) => block.text).join('\n');
    return normalize(value) === expected;
  } catch {
    return false;
  }
}

/** Call immediately before writing to the PTY. Never treats prior history as delivery. */
export function trackCodexReceipt(getPath: () => string | undefined, text: string): () => boolean {
  const expected = normalize(text);
  const since = Date.now();
  let path = getPath();
  let offset = 0;
  let inode: number | undefined;
  let confirmed = false;
  try {
    if (path) {
      const stat = statSync(path);
      offset = stat.size;
      inode = stat.ino;
    }
  } catch { /* The first turn can create the transcript. */ }

  return () => {
    if (confirmed || !expected) return confirmed;
    const current = getPath();
    if (!current) return false;
    let fd: number | undefined;
    try {
      fd = openSync(current, 'r');
      const stat = fstatSync(fd);
      // When the path becomes known late, only timestamped new turns qualify.
      const reset = current !== path || stat.ino !== inode || stat.size < offset;
      const start = Math.max(reset ? 0 : offset, stat.size - MAX_READ);
      if (start === stat.size) return false;
      const buffer = Buffer.allocUnsafe(stat.size - start);
      const count = readSync(fd, buffer, 0, buffer.length, start);
      const data = buffer.subarray(0, count);
      const end = data.lastIndexOf(10);
      if (end < 0) return false; // Retry the incomplete UTF-8/JSON line next time.
      const lines = data.toString('utf8', 0, end).split('\n');
      if (start > (reset ? 0 : offset)) lines.shift();
      path = current;
      inode = stat.ino;
      offset = start + end + 1;
      confirmed = lines.some(line => matches(line, expected, since, reset));
    } catch { /* A missing or unreadable transcript is not evidence of delivery. */ }
    finally { if (fd !== undefined) closeSync(fd); }
    return confirmed;
  };
}
