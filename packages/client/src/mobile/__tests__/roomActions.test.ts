import { describe, it, expect } from 'vitest';
import { ago } from '../roomActions';

describe('ago', () => {
  const now = Date.parse('2026-11-29T12:00:00Z');
  it('is coarse', () => {
    expect(ago('2026-11-29T11:59:40Z', now)).toBe('just now');
    expect(ago('2026-11-29T11:45:00Z', now)).toBe('15 min ago');
    expect(ago('2026-11-29T09:00:00Z', now)).toBe('3 h ago');
    expect(ago('2026-11-28T10:00:00Z', now)).toBe('yesterday');
    expect(ago('2026-11-25T12:00:00Z', now)).toBe('4 days ago');
  });
  it('is empty for no or bad input', () => {
    expect(ago(undefined, now)).toBe('');
    expect(ago('nope', now)).toBe('');
  });
});
