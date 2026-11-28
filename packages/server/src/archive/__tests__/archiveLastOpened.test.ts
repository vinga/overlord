import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let tmpHome: string;
let transcript: string;
const SID = 'a1b2c3d4-0000-4000-8000-000000000001';
const HOUR = 60 * 60 * 1000;
const T0 = Date.parse('2026-11-28T10:00:00.000Z');

beforeEach(() => {
  vi.resetModules();
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'overlord-archive-opened-'));
  for (const d of ['overlord', 'sessions', 'projects']) fs.mkdirSync(path.join(tmpHome, '.claude', d), { recursive: true });
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  transcript = path.join(tmpHome, '.claude', 'projects', '-tmp-room', `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '{"type":"user","sessionId":"x"}\n');
});

afterEach(() => {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
});

async function archived() {
  const { sessionStore } = await import('../../session/sessionStore.js');
  const { archiveManager } = await import('../archiveManager.js');
  sessionStore.upsertActive({
    overlordId: 'ovr-opened-test',
    cwd: '/tmp/room',
    startedAt: 1,
    color: '#fff',
    lineage: { currentSessionId: SID, history: [{ sessionId: SID, attachedAt: 1, transcriptPath: transcript, reason: 'initial' }] },
    sessionType: 'embedded',
  } as Parameters<typeof sessionStore.upsertActive>[0]);
  const entry = archiveManager.archive({ sessionId: SID, cwd: '/tmp/room', name: 'Old work', pid: 0, sourceTranscriptPath: transcript });
  expect(entry).not.toBeNull();
  return archiveManager;
}

describe('archive lastOpenedAt', () => {
  it('is absent until the archive is opened', async () => {
    const archiveManager = await archived();
    expect(archiveManager.get(SID)?.lastOpenedAt).toBeUndefined();
  });

  it('is stamped on open and exposed on the entry', async () => {
    const archiveManager = await archived();
    expect(archiveManager.markOpened(SID, T0)).toBe(true);
    expect(archiveManager.get(SID)?.lastOpenedAt).toBe(new Date(T0).toISOString());
    expect(archiveManager.list().find(e => e.sessionId === SID)?.lastOpenedAt).toBe(new Date(T0).toISOString());
  });

  it('keeps the rest of the archive record', async () => {
    const archiveManager = await archived();
    const before = archiveManager.get(SID)!;
    archiveManager.markOpened(SID, T0);
    const after = archiveManager.get(SID)!;
    expect(after.archivedAt).toBe(before.archivedAt);
    expect(after.transcripts).toEqual(before.transcripts);
    expect(after.roomId).toBe(before.roomId);
    expect(archiveManager.isArchived(SID)).toBe(true);
  });

  it('does not re-stamp within an hour, does after', async () => {
    const archiveManager = await archived();
    archiveManager.markOpened(SID, T0);
    expect(archiveManager.markOpened(SID, T0 + HOUR - 1)).toBe(false);
    expect(archiveManager.get(SID)?.lastOpenedAt).toBe(new Date(T0).toISOString());
    expect(archiveManager.markOpened(SID, T0 + HOUR)).toBe(true);
    expect(archiveManager.get(SID)?.lastOpenedAt).toBe(new Date(T0 + HOUR).toISOString());
  });

  it('ignores a session that is not archived', async () => {
    const archiveManager = await archived();
    expect(archiveManager.markOpened('not-archived', T0)).toBe(false);
  });
});
