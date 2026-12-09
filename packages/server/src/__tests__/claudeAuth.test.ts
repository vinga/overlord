import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyClaudeAuth } from '../pty/claudeAuth.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

afterEach(() => vi.unstubAllEnvs());
beforeEach(() => vi.stubEnv('OVERLORD_ANTHROPIC_API_KEY_FILE', '/nonexistent/overlord-test-key'));

describe('explicit Claude authentication', () => {
  it('removes competing credentials for subscription without mutating the parent', () => {
    const env = { ANTHROPIC_API_KEY: 'api-test', ANTHROPIC_AUTH_TOKEN: 'token-test',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-test', OVERLORD_ANTHROPIC_API_KEY: 'fallback-test',
      CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_BASE_URL: 'https://example.invalid', PATH: '/bin' };
    expect(applyClaudeAuth(env, 'subscription')).toEqual({ PATH: '/bin' });
    expect(env.ANTHROPIC_API_KEY).toBe('api-test');
  });

  it('sets the dedicated key only for an explicitly selected API process', () => {
    vi.stubEnv('OVERLORD_ANTHROPIC_API_KEY', 'dedicated-test');
    vi.stubEnv('ANTHROPIC_API_KEY', 'ambient-test');
    expect(applyClaudeAuth({ PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-test' }, 'api'))
      .toEqual({ PATH: '/bin', ANTHROPIC_API_KEY: 'dedicated-test' });
  });

  it('fails without an API key instead of falling back to a subscription', () => {
    vi.stubEnv('OVERLORD_ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    expect(() => applyClaudeAuth({}, 'api')).toThrow('OVERLORD_ANTHROPIC_API_KEY');
  });

  it('preserves the existing launch behavior when no mode is requested', () => {
    const env = { PATH: '/bin', ANTHROPIC_API_KEY: 'existing-test' };
    expect(applyClaudeAuth(env)).toBe(env);
  });

  it('reads the configured local key without restarting and keeps subscription separate', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-auth-key-'));
    try {
      const file = path.join(directory, 'key');
      vi.stubEnv('OVERLORD_ANTHROPIC_API_KEY', ''); vi.stubEnv('ANTHROPIC_API_KEY', '');
      vi.stubEnv('OVERLORD_ANTHROPIC_API_KEY_FILE', file);
      fs.writeFileSync(file, 'local-test-key\n', { mode: 0o600 });
      expect(applyClaudeAuth({}, 'api').ANTHROPIC_API_KEY).toBe('local-test-key');
      expect(applyClaudeAuth({}, 'subscription').ANTHROPIC_API_KEY).toBeUndefined();
      fs.writeFileSync(file, 'rotated-test-key\n');
      expect(applyClaudeAuth({}, 'api').ANTHROPIC_API_KEY).toBe('rotated-test-key');
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
});
