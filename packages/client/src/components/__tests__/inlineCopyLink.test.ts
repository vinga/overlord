// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { linkifyPaths } from '../DetailPanel';

// Ticket and PR tokens in the conversation carry a copy-link icon before their `+`.
describe('inline copy-link icon', () => {
  it('is added to a PR link, ahead of its +', () => {
    const html = linkifyPaths('<p><a href="https://github.com/o/r/pull/12">https://github.com/o/r/pull/12</a></p>', false);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const a = doc.querySelector('a[data-pr-ref]')!;
    expect(a.getAttribute('data-pr-ref')).toBe('o/r#12');
    const buttons = [...a.querySelectorAll('button')].map(b => b.className);
    expect(buttons).toEqual(['inlineCopyBtn', 'prAddBtn']);
  });
});

// Antigravity writes `[name](file:///abs/path#L19-L49)`; browsers block file://.
describe('file:// markdown links', () => {
  it('become file-path spans that open in the file viewer', () => {
    const html = linkifyPaths('<p><a href="file:///Users/x/repo/docs/plan%20a.md#L19-L49">plan a.md</a></p>', false);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect(doc.querySelector('a')).toBeNull();
    const span = doc.querySelector('span[data-file-path]')!;
    expect(span.getAttribute('data-file-path')).toBe('/Users/x/repo/docs/plan a.md');
    expect(span.getAttribute('data-file-line')).toBe('19');
    expect(span.textContent).toBe('plan a.md');
  });
});
