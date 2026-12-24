import { describe, it, expect } from 'vitest';
import * as os from 'os';
import * as fs from 'fs';
import { join } from 'path';

// sessionStore resolves its baseDir from $HOME — stub it before importing.
const TMP = fs.mkdtempSync(join(os.tmpdir(), 'ovr-autotitle-'));
process.env.HOME = TMP;
process.env.USERPROFILE = TMP;

const { parseAutoTitleWords, titleFromFirstWords } = await import('../session/titleRules.js');
const { sanitize } = await import('../session/globalSettingsStore.js');
const { StateManager } = await import('../session/stateManager.js');
const { sessionStore } = await import('../session/sessionStore.js');

describe('titleFromFirstWords', () => {
  it('adds ... only when words were left out', () => {
    expect(titleFromFirstWords('napraw  logowanie\nna telefonie proszę', 3)).toBe('napraw logowanie na...');
    expect(titleFromFirstWords('napraw logowanie', 3)).toBe('napraw logowanie');
    expect(titleFromFirstWords('one two three', 3)).toBe('one two three');
  });

  it('never exceeds 80 characters', () => {
    expect(titleFromFirstWords('x'.repeat(200), 6)).toBe(`${'x'.repeat(77)}...`);
    expect(titleFromFirstWords(`${'x'.repeat(79)} more`, 1)).toHaveLength(80);
  });

  it('skips slash commands but not paths, and ignores paste tags', () => {
    expect(titleFromFirstWords('/model opus', 6)).toBeUndefined();
    expect(titleFromFirstWords('  ', 6)).toBeUndefined();
    expect(titleFromFirstWords('/home/me/a.ts is broken', 6)).toBe('/home/me/a.ts is broken');
    expect(titleFromFirstWords('<pasted_content id="a1">fix it</pasted_content>', 6)).toBe('fix it');
  });
});

describe('settings', () => {
  it('keeps valid values and drops the rest', () => {
    expect(sanitize({ autoTitle: true, autoTitleWords: 8 })).toEqual({ autoTitle: true, autoTitleWords: 8 });
    for (const n of [0, 21, 2.5, '6']) expect(parseAutoTitleWords(n)).toBeUndefined();
    expect(sanitize({ autoTitleWords: 0 })).toEqual({});
  });
});

let n = 0;
const msg = (text: string) => JSON.stringify({
  timestamp: new Date(1_700_000_000_000 + n++ * 1000).toISOString(),
  type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
});

function codexSession(lines: string[], before?: (sm: InstanceType<typeof StateManager>, id: string) => void) {
  const sm = new StateManager(() => {});
  const id = `codex-title-${n++}`;
  const file = join(TMP, `rollout-${id}.jsonl`);
  const meta = JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id, cwd: '/tmp/x' } });
  fs.writeFileSync(file, [meta, ...lines].join('\n') + '\n');
  sm.addManagedProviderSession(id, '/tmp/x', 0, 'codex', 'Juniper');
  sessionStore.patchBySessionId(id, { autoTitleWords: 3 });
  before?.(sm, id);
  sm.attachProviderTranscript(id, file);
  return { sm, id, file, name: () => sm.getSession(id)!.proposedName, rec: () => sessionStore.getBySessionId(id)! };
}

describe('automatic title', () => {
  it('takes the first typed message, once', () => {
    const s = codexSession([msg('<environment_context>x'), msg('/status'), msg('fix the login page now')]);
    expect(s.name()).toBe('fix the login...');
    expect(s.rec()).toMatchObject({ proposedName: 'fix the login...' });
    expect(s.rec().autoTitleWords).toBeUndefined();
    s.sm.setSessionName(s.id, 'Mine');
    fs.appendFileSync(s.file, msg('something else entirely here') + '\n');
    s.sm.refreshTranscript(s.id);
    expect(s.name()).toBe('Mine');
  });

  it('waits while only commands were sent', () => {
    const s = codexSession([msg('/status')]);
    expect(s.name()).toBe('Juniper');
    fs.appendFileSync(s.file, msg('hello there') + '\n');
    s.sm.refreshTranscript(s.id);
    expect(s.name()).toBe('hello there');
  });

  it('a manual rename before the first message wins', () => {
    const s = codexSession([msg('fix the login page')], (sm, id) => sm.setSessionName(id, 'Mine'));
    expect(s.name()).toBe('Mine');
  });

  it('works from sent text where there is no transcript', () => {
    const sm = new StateManager(() => {});
    sm.addManagedProviderSession('opencode-title', '/tmp/x', 0, 'opencode', 'Juniper');
    sessionStore.patchBySessionId('opencode-title', { autoTitleWords: 2 });
    sm.applyAutoTitle('opencode-title', '/models');
    sm.applyAutoTitle('opencode-title', 'fix the login');
    expect(sm.getSession('opencode-title')!.proposedName).toBe('fix the...');
  });
});
