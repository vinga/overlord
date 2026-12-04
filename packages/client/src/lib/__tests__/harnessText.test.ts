import { describe, expect, it } from 'vitest';
import { harnessLabel, isHarnessText } from '../harnessText';

describe('harnessLabel', () => {
  it('names the skill from its base directory', () => {
    expect(harnessLabel('Base directory for this skill: /home/u/.claude/skills/hy-feature-release\n\n# Feature Release'))
      .toBe('Skill · hy-feature-release');
    expect(harnessLabel('Base directory for this skill: /x/skills/overlord-sessions/\n')).toBe('Skill · overlord-sessions');
  });

  it('labels a compaction summary', () => {
    const text = 'This session is being continued from a previous conversation that ran out of context.';
    expect(isHarnessText(text)).toBe(true);
    expect(harnessLabel(text)).toBe('Earlier conversation summary');
  });

  it('leaves ordinary messages alone', () => {
    expect(isHarnessText('fix the base directory')).toBe(false);
    expect(isHarnessText(undefined)).toBe(false);
  });
});
