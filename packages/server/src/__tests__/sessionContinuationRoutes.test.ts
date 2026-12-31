import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import express from 'express';
import type { Server } from 'http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpawnContext } from '../pty/spawnSession.js';

const mocks = vi.hoisted(() => ({
  resolveTranscriptPath: vi.fn(), spawnClaudeSession: vi.fn(), scheduleCodexTranscriptCapture: vi.fn(), scheduleAntigravityTranscriptCapture: vi.fn(),
  resolveProviderBinary: vi.fn((): string | null => '/bin/agent'),
  store: { getBySessionId: vi.fn((): object | undefined => ({ notes: 'session notes', group: 'Work', roomCwd: '/other-room' })), patch: vi.fn(), removeBySessionId: vi.fn() },
}));
vi.mock('../session/stateManager.js', () => ({ resolveTranscriptPath: mocks.resolveTranscriptPath }));
vi.mock('../session/sessionStore.js', () => ({ sessionStore: mocks.store }));
vi.mock('../pty/spawnSession.js', () => ({ spawnClaudeSession: mocks.spawnClaudeSession }));
vi.mock('../session/codexSession.js', () => ({ buildCodexSpawnArgs: () => ['--test'], scheduleCodexTranscriptCapture: mocks.scheduleCodexTranscriptCapture }));
vi.mock('../session/antigravitySession.js', async importOriginal => ({ ...await importOriginal<object>(), buildAntigravitySpawnArgs: () => ['--test'], scheduleAntigravityTranscriptCapture: mocks.scheduleAntigravityTranscriptCapture }));
vi.mock('../pty/providerAvailability.js', () => ({ resolveProviderBinary: mocks.resolveProviderBinary }));
import { registerSessionContinuationRoutes } from '../api/sessionContinuationRoutes.js';

let server: Server;
let directory: string;
let url: string;
let ctx: SpawnContext;
const delivery = { hasLivePty: vi.fn(() => true), send: vi.fn(async (_s: object, _t: string) => {}),
  open: vi.fn(async (_id: string, _p: string): Promise<{ status: number; body: Record<string, unknown> }> => ({ status: 200, body: { ok: true } })) };
let handoffDir: string | undefined;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv('OVERLORD_ANTHROPIC_API_KEY_FILE', '/nonexistent/overlord-test-key');
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-continue-route-'));
  const transcript = path.join(directory, 'source.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'Continue my task' } }) + '\n');
  mocks.resolveTranscriptPath.mockReturnValue(transcript);
  mocks.spawnClaudeSession.mockImplementation((_ctx, opts) => {
    const contextPath = JSON.parse(opts.prompt.match(/file at (".*?")\./)[1]);
    handoffDir = path.dirname(contextPath);
    return { ovrId: 'ovr-new', ptySessionId: 'pty-new' };
  });
  const source = { sessionId: 'source', overlordId: 'ovr-source', cwd: directory,
    proposedName: 'Task', sessionType: 'embedded', provider: 'claude' };
  ctx = {
    stateManager: { getSession: vi.fn(() => source), addManagedProviderSession: vi.fn(),
      setPid: vi.fn(), setSessionGroup: vi.fn(), setSessionIcon: vi.fn(), moveSessionToRoom: vi.fn(), remove: vi.fn() },
    ptyManager: { spawn: vi.fn(), getPid: vi.fn(() => 123), kill: vi.fn() },
    ovrToPty: new Map(), ptyToOvr: new Map(), broadcastRaw: vi.fn(),
  } as unknown as SpawnContext;
  const app = express();
  registerSessionContinuationRoutes(app, ctx, delivery);
  server = await new Promise<Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/sessions/source/continue`;
});
afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  fs.rmSync(directory, { recursive: true, force: true });
  if (handoffDir) fs.rmSync(handoffDir, { recursive: true, force: true });
  handoffDir = undefined;
  vi.unstubAllEnvs();
});
const post = (body: object) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('session continuation API', () => {
  it.each(['subscription', 'api'])('starts Claude with explicit %s and preserves the source', async claudeAuthMode => {
    vi.stubEnv('OVERLORD_ANTHROPIC_API_KEY', 'test-key');
    const response = await post({ provider: 'claude', claudeAuthMode });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, sessionId: 'ovr-new' });
    expect(mocks.spawnClaudeSession).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      cwd: directory, metadata: expect.objectContaining({ claudeAuthMode, continuedFrom: 'ovr-source', group: 'Work', roomCwd: '/other-room' }),
    }));
    expect(ctx.ptyManager.kill).not.toHaveBeenCalled();
    expect(ctx.stateManager.remove).not.toHaveBeenCalled();
  });

  it('refuses API without a key without starting another agent', async () => {
    vi.stubEnv('OVERLORD_ANTHROPIC_API_KEY', ''); vi.stubEnv('ANTHROPIC_API_KEY', '');
    expect((await post({ provider: 'claude', claudeAuthMode: 'api' })).status).toBe(409);
    expect(mocks.spawnClaudeSession).not.toHaveBeenCalled();
    expect(ctx.ptyManager.spawn).not.toHaveBeenCalled();
  });

  it.each([{ provider: 'unknown' }, { provider: 'codex', claudeAuthMode: 'api' }, { provider: 'claude', claudeAuthMode: 'auto' }])('rejects invalid choices %j', async body => {
    expect((await post(body)).status).toBe(400);
    expect(mocks.spawnClaudeSession).not.toHaveBeenCalled();
  });

  it('starts Codex with the handoff prompt and registers its transcript capture', async () => {
    const response = await post({ provider: 'codex' });
    expect(response.status).toBe(200);
    const { sessionId } = await response.json();
    const spawn = vi.mocked(ctx.ptyManager.spawn).mock.calls[0];
    expect(spawn[0]).toBe(sessionId);
    expect(spawn[5]).toBe('codex');
    expect(spawn[4]?.[1]).toContain('Continue the user');
    const contextPath = JSON.parse(spawn[4]![1].match(/file at (".*?")\./)![1]);
    handoffDir = path.dirname(contextPath);
    expect(ctx.ovrToPty.get(sessionId)).toBe(sessionId);
    // From the record: the in-memory source has no group or room move.
    expect(ctx.stateManager.setSessionGroup).toHaveBeenCalledWith(sessionId, 'Work');
    expect(ctx.stateManager.moveSessionToRoom).toHaveBeenCalledWith(sessionId, '/other-room');
    expect(mocks.scheduleCodexTranscriptCapture).toHaveBeenCalledWith(ctx.stateManager, sessionId, directory, expect.any(Number));
  });

  it('starts Antigravity with an interactive handoff prompt and its own transcript capture', async () => {
    const response = await post({ provider: 'antigravity' });
    expect(response.status).toBe(200);
    const { sessionId } = await response.json();
    expect(sessionId).toMatch(/^antigravity-/);
    const spawn = vi.mocked(ctx.ptyManager.spawn).mock.calls[0];
    expect(spawn[5]).toBe('agy');
    expect(spawn[4]?.[1]).toBe('--prompt-interactive');
    handoffDir = path.dirname(JSON.parse(spawn[4]![2].match(/file at (".*?")\./)![1]));
    expect(mocks.scheduleAntigravityTranscriptCapture).toHaveBeenCalledWith(ctx.stateManager, sessionId);
    expect(mocks.scheduleCodexTranscriptCapture).not.toHaveBeenCalled();
  });

  it('reports a missing Antigravity CLI before spawning', async () => {
    mocks.resolveProviderBinary.mockReturnValueOnce(null);
    const response = await post({ provider: 'antigravity' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'provider-missing', provider: 'antigravity' });
    expect(ctx.ptyManager.spawn).not.toHaveBeenCalled();
  });

  it('reports missing history before spawning', async () => {
    mocks.resolveTranscriptPath.mockReturnValue(null);
    expect((await post({ provider: 'codex' })).status).toBe(409);
    expect(ctx.ptyManager.spawn).not.toHaveBeenCalled();
  });

  it('cleans up a failed Codex launch without touching the source agent', async () => {
    vi.mocked(ctx.ptyManager.spawn).mockImplementation((_id, _cwd, _cols, _rows, args) => {
      handoffDir = path.dirname(JSON.parse(args![1].match(/file at (".*?")\./)![1]));
      throw new Error('CLI unavailable');
    });
    const response = await post({ provider: 'codex' });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'CLI unavailable' });
    expect(ctx.ovrToPty.size).toBe(0);
    expect(ctx.ptyToOvr.size).toBe(0);
    expect(ctx.stateManager.remove).toHaveBeenCalledWith(expect.stringMatching(/^codex-/));
    expect(ctx.stateManager.remove).not.toHaveBeenCalledWith('source');
    expect(fs.existsSync(handoffDir!)).toBe(false);
  });

  it('prepares context for an existing closed session without spawning or sending', async () => {
    const source = ctx.stateManager.getSession('source')!;
    const target = { ...source, sessionId: 'target', overlordId: 'ovr-target', state: 'closed' as const, cwd: '/other-project' };
    vi.mocked(ctx.stateManager.getSession).mockImplementation(id => id === 'source' ? source : id === 'target' ? target : undefined);
    const response = await fetch(url.replace('/continue', '/merge'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetSessionId: 'target' }),
    });
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.sessionId).toBe('ovr-target');
    expect(data.prompt).toContain('existing session');
    expect(data.prompt).toContain('/other-project');
    handoffDir = path.dirname(JSON.parse(data.prompt.match(/file at (".*?") /)[1]));
    expect(fs.existsSync(path.join(handoffDir!, 'transcript.jsonl'))).toBe(true);
    expect(ctx.ptyManager.spawn).not.toHaveBeenCalled();
    expect(mocks.spawnClaudeSession).not.toHaveBeenCalled();
  });

  describe('take-over', () => {
    const takeOver = (target: object, body: object = { sourceSessionId: 'source' }) => {
      const source = ctx.stateManager.getSession('source')!;
      const t = { ...source, sessionId: 'target', overlordId: 'ovr-target', state: 'waiting', cwd: '/other-project', ...target };
      vi.mocked(ctx.stateManager.getSession).mockImplementation(id => (id === 'source' ? source : id === 'target' ? t : undefined) as typeof source);
      return fetch(url.replace('/source/continue', '/target/take-over'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
    };
    const contextOf = (prompt: string) => {
      const file = JSON.parse(prompt.match(/First read (".*?") and/)![1]);
      handoffDir = path.dirname(file);
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    };

    it('sends the message at once to a running session', async () => {
      const response = await takeOver({});
      expect(await response.json()).toEqual({ ok: true, sessionId: 'ovr-target', resumed: false });
      const [session, prompt] = delivery.send.mock.calls[0];
      expect(session).toMatchObject({ sessionId: 'target' });
      expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(512);
      expect(contextOf(prompt)).toMatchObject({ sourceSessionId: 'ovr-source', instructions: expect.stringContaining('take over') });
      expect(delivery.open).not.toHaveBeenCalled();
    });

    it('reopens a closed session with the message', async () => {
      delivery.hasLivePty.mockReturnValueOnce(false);
      const response = await takeOver({ state: 'closed', needsPermission: true });
      expect(await response.json()).toMatchObject({ resumed: true });
      expect(delivery.open).toHaveBeenCalledExactlyOnceWith('target', expect.stringContaining('Take over the work'));
      expect(delivery.send).not.toHaveBeenCalled();
      contextOf(delivery.open.mock.calls[0][1]);
    });

    it('reports a failed reopen and removes the handoff', async () => {
      delivery.hasLivePty.mockReturnValueOnce(false);
      delivery.open.mockResolvedValueOnce({ status: 409, body: { error: 'codex CLI is not installed' } });
      const response = await takeOver({ state: 'closed' });
      expect(response.status).toBe(409);
      expect((await response.json()).error).toContain('not installed');
      const file = JSON.parse(delivery.open.mock.calls[0][1].match(/First read (".*?") and/)![1]);
      expect(fs.existsSync(path.dirname(file))).toBe(false);
    });

    it('does not type into a session that shows a dialog', async () => {
      expect((await takeOver({ needsPermission: true })).status).toBe(409);
      expect((await takeOver({ pendingQuestion: {} })).status).toBe(409);
      expect(delivery.send).not.toHaveBeenCalled();
    });

    it('rejects itself, unknown sources and notes', async () => {
      expect((await takeOver({}, { sourceSessionId: 'target' })).status).toBe(400);
      expect((await takeOver({}, { sourceSessionId: 'nope' })).status).toBe(404);
      expect((await takeOver({ sessionType: 'note' })).status).toBe(400);
    });
  });

  it('rejects merging a conversation into itself', async () => {
    const response = await fetch(url.replace('/continue', '/merge'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetSessionId: 'source' }),
    });
    expect(response.status).toBe(400);
  });

  it('lists targets across rooms once, excluding the source and non-agent sessions', async () => {
    const source = ctx.stateManager.getSession('source')!;
    const target = { ...source, sessionId: 'target', overlordId: 'ovr-target' };
    Object.assign(ctx.stateManager, { getSnapshot: () => ({ rooms: [
      { id: '/p', name: 'Project', sessions: [source, target, { ...target, sessionType: 'note' }] },
      { name: 'Starred', sessions: [target] },
    ] }) });
    const response = await fetch(url.replace('/continue', '/merge-targets'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ currentRoomId: '/p', sessions: [expect.objectContaining({ sessionId: 'target', room: 'Project', roomId: '/p' })] });
  });
});
