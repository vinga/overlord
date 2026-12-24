import { describe, it, expect } from 'vitest';
import { parseScreenQuestion, __testing } from '../permissionChecker.js';

const { looksLikeAskUserQuestion } = __testing;

const RULE = '─'.repeat(80);

// Windows console (Claude Code on win32): the caret is a plain `>`, the tab bar has
// no `☐`/`☒` chips (`√` marks an answered tab), and the review step has no
// "Review your answers" heading — just the answers and `> 1. Submit answers`.
const REVIEW = [
  '● Da się to zmieścić.',
  '',
  RULE,
  '  Ask  Typ zagadki √   Miejsce √   Submit ',
  '',
  '  Typ zagadki:  Ciąg liczb (Recommended)',
  '  Miejsce:      Odcinek 4',
  '',
  '  > 1. Submit answers',
  '    2. Cancel',
  '',
  '  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel',
  RULE,
].join('\n');

const QUESTION = [
  RULE,
  '  Ask  Typ zagadki   Miejsce   Submit ',
  '',
  'Jaki typ zagadki?',
  '',
  '  1. Ciąg liczb',
  '     2, 3, 5, 9, 17, ?',
  '> 2. Układ symboli',
  '  3. Type something.',
  '',
  '  4. Chat about this',
  '',
  '  ↑/↓ to navigate · enter to select · esc to cancel',
  RULE,
].join('\n');

describe('Windows AskUserQuestion screen', () => {
  it('the review step is not a question', () => {
    expect(looksLikeAskUserQuestion(REVIEW)).toBe(false);
  });

  it.runIf(process.platform === 'win32')('reads a `>` caret row as an option, not the question', () => {
    expect(looksLikeAskUserQuestion(QUESTION)).toBe(true);
    const q = parseScreenQuestion(QUESTION)!.questions[0];
    expect(q.question).toBe('Jaki typ zagadki?');
    expect(q.options.map(o => o.label)).toEqual(['Ciąg liczb', 'Układ symboli', 'Type something.', 'Chat about this']);
    expect(q.cursor).toBe(1);
  });
});
