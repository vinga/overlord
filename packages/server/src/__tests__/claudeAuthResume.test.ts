import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), getBySessionId: vi.fn() }));
vi.mock('node-pty', () => ({ spawn: mocks.spawn }));
vi.mock('../session/sessionStore.js', () => ({ sessionStore: { getBySessionId: mocks.getBySessionId } }));
vi.mock('../pty/folderTrust.js', () => ({ isAutoTrustEnabled: () => false }));
vi.mock('../pty/lazyMcp.js', () => ({ withLazyMcpConfig: (args: string[]) => args }));
const { PtyManager } = await import('../pty/ptyManager.js');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.spawn.mockReturnValue({ pid: 123, onData: vi.fn(), onExit: vi.fn() });
  vi.stubEnv('OVERLORD_ANTHROPIC_API_KEY', 'dedicated-test');
  vi.stubEnv('ANTHROPIC_API_KEY', 'ambient-test');
});
afterEach(() => vi.unstubAllEnvs());

describe('Claude authentication on PTY resume', () => {
  it.each(['api', 'subscription'])('restores the saved %s mode for a resumed session', mode => {
    mocks.getBySessionId.mockReturnValue({ claudeAuthMode: mode });
    const manager = new PtyManager();
    manager.spawn('pty-new', '/tmp', 80, 24, ['--resume', 'source-sid']);
    expect(mocks.getBySessionId).toHaveBeenCalledWith('source-sid');
    const env = mocks.spawn.mock.calls[0][2].env;
    expect(env.ANTHROPIC_API_KEY).toBe(mode === 'api' ? 'dedicated-test' : undefined);
    expect(env.OVERLORD_ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('never exports the dedicated Claude fallback key to a Codex process', () => {
    new PtyManager().spawn('codex-new', '/tmp', 80, 24, [], 'codex');
    expect(mocks.spawn.mock.calls[0][2].env.OVERLORD_ANTHROPIC_API_KEY).toBeUndefined();
  });
});
