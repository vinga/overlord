import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export type ClaudeAuthMode = 'subscription' | 'api';

export function claudeApiKey(): string | undefined {
  const environmentKey = process.env.OVERLORD_ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY;
  if (environmentKey) return environmentKey;
  try {
    return fs.readFileSync(process.env.OVERLORD_ANTHROPIC_API_KEY_FILE
      || path.join(os.homedir(), '.claude', 'overlord', 'anthropic-api-key'), 'utf8').trim() || undefined;
  } catch { return undefined; }
}

/** Auth belongs to this process; never change the saved Claude login. */
export function applyClaudeAuth(env: Record<string, string>, mode?: ClaudeAuthMode): Record<string, string> {
  if (!mode) return env;
  const next = { ...env };
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_BASE_URL']) {
    delete next[key];
  }
  // The dedicated fallback key must not leak into subscription/tool processes.
  delete next.OVERLORD_ANTHROPIC_API_KEY;
  if (mode === 'api') {
    const key = claudeApiKey();
    if (!key) throw new Error('Configure OVERLORD_ANTHROPIC_API_KEY in the server environment to use Claude API');
    next.ANTHROPIC_API_KEY = key;
  }
  return next;
}
