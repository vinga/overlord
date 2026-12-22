import { describe, expect, it } from 'vitest';
import { bashCommand, viewSetsInCommand } from '../viewChips';

describe('viewSetsInCommand', () => {
  it('reads id and title from ovr view set, in pipes and paths', () => {
    expect(viewSetsInCommand('git diff | ovr view set changes --component Diff --title "Diff view: this change"'))
      .toEqual([{ id: 'changes', title: 'Diff view: this change' }]);
    expect(viewSetsInCommand("cd x && /a/bin/ovr view set rollout --component Markdown --title 'PS 1.2: rollout' --file f.md"))
      .toEqual([{ id: 'rollout', title: 'PS 1.2: rollout' }]);
    expect(viewSetsInCommand('ovr view set decisions --component Decisions --attention < d.json')).toEqual([{ id: 'decisions' }]);
  });

  it('skips other ovr commands, variables as titles, and repeats', () => {
    expect(viewSetsInCommand('ovr view rm changes; ovr view ls')).toEqual([]);
    expect(viewSetsInCommand('ovr view set a --title "$T"; ovr view set a --title second')).toEqual([{ id: 'a', title: 'second' }]);
    expect(viewSetsInCommand('echo overview set')).toEqual([]);
  });

  it('reads the command of a Bash row only', () => {
    expect(bashCommand({ toolName: 'Bash', inputJson: '{"command":"ovr view set x"}' })).toBe('ovr view set x');
    expect(bashCommand({ toolName: 'Read', inputJson: '{"command":"x"}' })).toBeUndefined();
    expect(bashCommand({ toolName: 'Bash', inputJson: '{"comm' })).toBeUndefined();
  });
});
