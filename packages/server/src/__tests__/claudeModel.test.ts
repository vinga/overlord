import { describe, it, expect, vi } from 'vitest';
import { parseClaudeModel } from '../pty/claudeModel.js';
import { spawnClaudeSession, type SpawnContext } from '../pty/spawnSession.js';

describe('parseClaudeModel', () => {
  it('accepts aliases and full names', () => {
    for (const m of ['fable', 'opus[1m]', 'claude-opus-5-6', 'us.anthropic.claude-opus-5-6-v1:0']) {
      expect(parseClaudeModel(m)).toEqual({ ok: true, model: m });
    }
  });
  it('treats absent, empty and "default" as no model', () => {
    for (const m of [undefined, null, '', '  ', 'default']) expect(parseClaudeModel(m).ok && parseClaudeModel(m)).toEqual({ ok: true });
  });
  it('rejects flags, shell characters and other types', () => {
    for (const m of ['--resume', 'opus fable', 'opus"; rm x', 'opus$(x)', 'opus[2m]', 'a\nb', 5, {}, ['opus']]) {
      expect(parseClaudeModel(m)).toEqual({ ok: false });
    }
  });
});

describe('spawnClaudeSession — model', () => {
  const argsFor = (opts: { model?: string; prompt?: string }): string[] => {
    const spawn = vi.fn();
    const ctx = {
      ptyManager: { spawn },
      stateManager: { mintReservedOvrId: () => 'ovr-x', trackPendingPtySpawn: () => {} },
      ovrToPty: new Map(), ptyToOvr: new Map(), broadcastRaw: () => {},
    } as unknown as SpawnContext;
    spawnClaudeSession(ctx, { cwd: process.cwd(), ...opts });
    return spawn.mock.calls[0][4] as string[];
  };
  it('adds --model before the prompt', () => {
    expect(argsFor({ model: 'fable', prompt: 'hi' }).slice(2)).toEqual(['--model', 'fable', 'hi']);
  });
  it('adds no flag without a model', () => {
    expect(argsFor({ prompt: 'hi' })).not.toContain('--model');
  });
});
