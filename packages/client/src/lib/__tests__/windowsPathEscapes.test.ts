import { describe, it, expect } from 'vitest';
import { keepWindowsPathBackslashes } from '../windowsPathEscapes';
import { renderMarkdown } from '../../components/detail/markdown';

describe('keepWindowsPathBackslashes', () => {
  it('keeps \\. in a Windows path through markdown', () => {
    const html = renderMarkdown('- Pole: C:\\projekty\\matma-z-sercem-pole\\.shots\\pole\\czas-1.png');
    expect(html).toContain('matma-z-sercem-pole\\.shots\\pole');
  });

  it('keeps \\_ in a Windows path', () => {
    expect(keepWindowsPathBackslashes('see C:\\a\\_b\\c')).toBe('see C:\\a\\\\_b\\c');
  });

  it('leaves code spans, fences and plain escapes alone', () => {
    const md = 'a \\* b `C:\\x\\.y`\n```\nC:\\x\\.y\n```';
    expect(keepWindowsPathBackslashes(md)).toBe(md);
  });

  it('does not double an already doubled backslash', () => {
    expect(keepWindowsPathBackslashes('C:\\\\.x')).toBe('C:\\\\.x');
  });
});
