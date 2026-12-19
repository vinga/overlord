// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { renderMarkdown } from '../markdown';

describe('file:// links (Antigravity)', () => {
  it('a Windows file URL gives a drive path, not "/C:/…"', () => {
    const html = renderMarkdown('[01-czemu-tak.png](file:///C:/projekty/matma-z-sercem/.shots/01-czemu-tak.png)');
    expect(html).toContain('data-file-path="C:/projekty/matma-z-sercem/.shots/01-czemu-tak.png"');
  });

  it('a POSIX file URL keeps its leading slash, and the line', () => {
    const html = renderMarkdown('[a.ts](file:///Users/k/a%20b.ts#L19-L49)');
    expect(html).toContain('data-file-path="/Users/k/a b.ts"');
    expect(html).toContain('data-file-line="19"');
  });
});
