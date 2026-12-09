import { describe, it, expect } from 'vitest';
import { resolveShell } from '../shell';

describe('resolveShell', () => {
  it('follows the screen width by default', () => {
    expect(resolveShell({ search: '', stored: null, narrow: true })).toBe('mobile');
    expect(resolveShell({ search: '', stored: null, narrow: false })).toBe('desktop');
  });

  it('lets the URL force a shell', () => {
    expect(resolveShell({ search: '?desktop=1', stored: null, narrow: true })).toBe('desktop');
    expect(resolveShell({ search: '?mobile=1', stored: null, narrow: false })).toBe('mobile');
  });

  it('remembers a forced shell', () => {
    expect(resolveShell({ search: '', stored: 'desktop', narrow: true })).toBe('desktop');
  });

  it('URL beats the remembered choice, and ?shell=auto clears it', () => {
    expect(resolveShell({ search: '?mobile=1', stored: 'desktop', narrow: false })).toBe('mobile');
    expect(resolveShell({ search: '?shell=auto', stored: 'desktop', narrow: true })).toBe('mobile');
  });

  it('ignores a corrupt stored value', () => {
    expect(resolveShell({ search: '', stored: 'tablet', narrow: false })).toBe('desktop');
  });
});
