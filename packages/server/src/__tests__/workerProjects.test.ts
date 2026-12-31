import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('child_process', async (orig) => ({
  ...(await orig<typeof import('child_process')>()),
  spawn: spawnMock,
}));

import { StateManager } from '../session/stateManager.js';
import { isWorkerProjectSlug } from '../session/workerProjects.js';
import { encodeProjectSlug } from '../brain/brainContext.js';
import { runClaudeQuery } from '../ai/claudeQuery.js';

const projects = path.join(os.homedir(), '.claude', 'projects');
const workerSlug = encodeProjectSlug(path.join(os.homedir(), '.claude', 'overlord', 'query-worker'));
const userSlug = 'C--projekty-my-worker-app';

function transcript(slug: string, id: string, ageDays: number): string {
  const file = path.join(projects, slug, `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const at = new Date(Date.now() - ageDays * 86_400_000);
  fs.writeFileSync(file, JSON.stringify({
    type: 'user', cwd: '/projekty/my-worker-app', timestamp: at.toISOString(),
    message: { role: 'user', content: 'hi' },
  }) + '\n');
  fs.utimesSync(file, at, at);
  return file;
}

function manager() {
  const sm = Object.create(StateManager.prototype);
  Object.assign(sm, {
    sessions: new Map(),
    sessionsByOvrId: new Map(),
    recentlyDeletedSids: new Map(),
    generateOvrId: () => 'ovr-test',
    sessionColorByOvrId: () => '#fff',
    onChange: vi.fn(),
  });
  return sm;
}

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

describe('Overlord worker folders', () => {
  it('matches only its own folders', () => {
    expect(isWorkerProjectSlug(workerSlug)).toBe(true);
    expect(isWorkerProjectSlug(workerSlug.replace('query-worker', 'haiku-worker'))).toBe(true);
    expect(isWorkerProjectSlug(userSlug)).toBe(false);
  });

  it('skips worker transcripts at boot but loads a project with "worker" in its name', async () => {
    transcript(workerSlug, id(1), 0);
    transcript(userSlug, id(2), 0);
    const sm = manager();
    await sm.loadClosedSessionsFromTranscripts();
    expect([...sm.sessions.keys()]).toEqual([id(2)]);
  });

  it('deletes worker files after 1 day, others after 7', async () => {
    const worker = transcript(workerSlug, id(3), 2);
    const recent = transcript(userSlug, id(4), 2);
    const old = transcript(userSlug, id(5), 8);
    await manager().cleanupStaleTranscripts();
    expect([worker, recent, old].map((f) => fs.existsSync(f))).toEqual([false, true, false]);
  });
});

it('runs background queries without saving a session', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
  spawnMock.mockReturnValue(child);
  const answer = runClaudeQuery('q');
  child.stdout.emit('data', Buffer.from('ok'));
  child.emit('close', 0);
  expect(await answer).toBe('ok');
  expect(spawnMock.mock.calls[0][1]).toContain('--no-session-persistence');
});
