import { describe, it, expect, beforeEach } from 'vitest';
import { feedCompactDetector, clearCompactDetector, isIdleCompaction, screenShowsCompacting } from '../pty/compactDetect.js';

describe('isIdleCompaction', () => {
  const now = Date.parse('2026-11-29T15:00:00Z');
  it('is idle when the transcript has been quiet over a minute', () => {
    expect(isIdleCompaction('2026-11-29T14:07:57Z', now)).toBe(true);
  });
  it('is not idle right after a transcript write (auto-compaction mid-turn)', () => {
    expect(isIdleCompaction('2026-11-29T14:59:50Z', now)).toBe(false);
  });
  it('is not idle without a timestamp', () => {
    expect(isIdleCompaction(undefined, now)).toBe(false);
    expect(isIdleCompaction('garbage', now)).toBe(false);
  });
});

describe('screenShowsCompacting', () => {
  it('is true for the status line', () => {
    expect(screenShowsCompacting('❯ /compact\n✢ Compacting conversation… (1s)\n───\n❯ ')).toBe(true);
  });
  it('is false for the same words in tool output or code', () => {
    expect(screenShowsCompacting('   1 · Compacting conversation… (0s)\n')).toBe(false);
    expect(screenShowsCompacting("      +    sm.addPtyCompact('s', '· Compacting conversation… (0s)');\n")).toBe(false);
    expect(screenShowsCompacting('⏺ The spinner says "Compacting conversation"\n')).toBe(false);
    expect(screenShowsCompacting(null)).toBe(false);
  });
});

describe('feedCompactDetector', () => {
  const key = 'test-key';
  beforeEach(() => clearCompactDetector(key));

  it('matches when the TUI draws spaces as cursor-forward (ESC[1C)', () => {
    const hits: string[] = [];
    feedCompactDetector(key, '\x1b[2K✻ Compacting\x1b[1Cconversation…\x1b[1C(esc\x1b[1Cto\x1b[1Cinterrupt)', l => hits.push(l));
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatch(/^Compacting conversation/);
    expect(hits[0]).toContain('esc to interrupt');
  });

  it('matches plain text with real spaces', () => {
    const hits: string[] = [];
    feedCompactDetector(key, '✻ Compacting conversation… (esc to interrupt)', l => hits.push(l));
    expect(hits).toHaveLength(1);
  });

  it('matches across chunk boundaries', () => {
    const hits: string[] = [];
    feedCompactDetector(key, '✻ Compacting\x1b[1C', l => hits.push(l));
    expect(hits).toHaveLength(0);
    feedCompactDetector(key, 'conversation…', l => hits.push(l));
    expect(hits).toHaveLength(1);
  });

  it('matches the real status line as recorded from Claude', () => {
    const hits: string[] = [];
    feedCompactDetector(key, '\r\x1b[10A❯ /compact\x1b[K\r\x1b[1B\x1b[K\r\x1b[1B· Compacting conversation… (0s)\x1b[K', l => hits.push(l));
    expect(hits).toEqual(['Compacting conversation (0s)']);
  });

  it('does not fire on code or text that contains the words', () => {
    const hits: string[] = [];
    feedCompactDetector(key, '    // Detect "Compacting conversation" in PTY output\r\n', l => hits.push(l));
    feedCompactDetector(key, "+    sm.addPtyCompact('sid', 'Compacting conversation… (0s)');\r\n", l => hits.push(l));
    expect(hits).toHaveLength(0);
  });

  it('does not fire on unrelated output', () => {
    const hits: string[] = [];
    feedCompactDetector(key, 'Ionizing\x1b[1C(5s\x1b[1C·\x1b[1C408\x1b[1Ctokens)', l => hits.push(l));
    expect(hits).toHaveLength(0);
  });
});
