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
    expect(harnessLabel(text)).toBe('New session');
  });

  it('folds a skill reloaded after compaction', () => {
    const text = '(Reload of /hy-deliver: nothing was run. Below is the text loaded earlier. For a new run, call the Skill tool again.)\n\n'
      + 'Base directory for this skill: /Users/u/.claude/skills/hy-deliver\n\n# PR Lifecycle Skill';
    expect(isHarnessText(text)).toBe(true);
    expect(harnessLabel(text)).toBe('Skill reload · hy-deliver');
    expect(isHarnessText('(Reload of the page please)')).toBe(false);
  });

  it('leaves ordinary messages alone', () => {
    expect(isHarnessText('fix the base directory')).toBe(false);
    expect(isHarnessText(undefined)).toBe(false);
  });
});
