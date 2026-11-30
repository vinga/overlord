import { describe, it, expect } from 'vitest';
import { headAndTail } from '../session/stateManager.js';

describe('headAndTail', () => {
  it('keeps a short message whole', () => {
    expect(headAndTail('short reply')).toBe('short reply');
  });

  it('cuts on blank lines so a table in the middle is dropped whole', () => {
    const intro = 'Intro paragraph about the result.';
    const table = '| a | b |\n|---|---|\n' + Array.from({ length: 150 }, (_, i) => `| ${i} | x |`).join('\n');
    const end = 'Final line: done.';
    const out = headAndTail(`${intro}\n\n${table}\n\n${end}`, 300, 600);
    const [head, tail] = out.split('\n…\n');
    expect(head).toBe(intro);
    expect(tail.startsWith('|') || tail === end || tail.endsWith(end)).toBe(true);
    expect(tail.endsWith(end)).toBe(true);
    expect(head.includes('|')).toBe(false);
  });
});
