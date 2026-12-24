import { describe, expect, it } from 'vitest';
import { isLongText, longTextLabel, longTextSize } from '../longText';

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');

describe('longText', () => {
  it('folds by length or by line count, not ordinary messages', () => {
    expect(isLongText('fix the button')).toBe(false);
    expect(isLongText(lines(25))).toBe(false);
    expect(isLongText(lines(26))).toBe(true);
    expect(isLongText('x'.repeat(1501))).toBe(true);
    expect(isLongText(undefined)).toBe(false);
  });

  it('labels with your own words, not the paste', () => {
    const paste = `<pasted_content id="ab12">\n${lines(40)}\n</pasted_content id="ab12">`;
    expect(longTextLabel(`${paste}\nwhy does this fail?`)).toBe('why does this fail?');
    expect(longTextLabel(paste)).toBe('line 1');
  });

  it('says how much is folded', () => {
    expect(longTextSize(lines(48))).toBe('48 lines');
    expect(longTextSize('x'.repeat(3200))).toBe('3,200 characters');
  });
});
