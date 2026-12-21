import { describe, it, expect } from 'vitest';
import { startedBeforeBoot, takeRemovedSessionId } from '../sessionWatcher.js';

describe('startedBeforeBoot', () => {
  const now = 1_800_000_000_000;
  const uptimeSec = 600; // booted 10 min ago

  it('flags a pid file written before the reboot', () => {
    expect(startedBeforeBoot({ startedAt: now - 3_600_000 }, now, uptimeSec)).toBe(true);
  });

  it('keeps a session started after boot', () => {
    expect(startedBeforeBoot({ startedAt: now - 60_000 }, now, uptimeSec)).toBe(false);
  });

  it('keeps a session with no startedAt', () => {
    expect(startedBeforeBoot({ startedAt: undefined as unknown as number }, now, uptimeSec)).toBe(false);
  });
});

describe('takeRemovedSessionId', () => {
  it('reports the session when its only pid file goes away', () => {
    const map = new Map([['/s/100.json', 'sid-a'], ['/s/200.json', 'sid-b']]);
    expect(takeRemovedSessionId(map, '/s/100.json')).toBe('sid-a');
    expect([...map.keys()]).toEqual(['/s/200.json']);
  });

  it('stays quiet when a resumed process already holds the same session', () => {
    // old pid 100 was killed; `claude --resume` (pid 200) unlinks its stale file
    const map = new Map([['/s/100.json', 'sid-a'], ['/s/200.json', 'sid-a']]);
    expect(takeRemovedSessionId(map, '/s/100.json')).toBeNull();
    expect(takeRemovedSessionId(map, '/s/200.json')).toBe('sid-a');
  });

  it('ignores a file it never tracked', () => {
    expect(takeRemovedSessionId(new Map(), '/s/1.json')).toBeNull();
  });
});
