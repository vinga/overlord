import { describe, it, expect } from 'vitest';
import { previewText } from '../SessionList';

describe('previewText', () => {
  it('drops markdown punctuation and collapses whitespace', () => {
    expect(previewText('Zrobione.\n\n**Nagłówek rozmowy** ma `trzy` linie')).toBe('Zrobione. Nagłówek rozmowy ma trzy linie');
    expect(previewText('## Plan\n- krok')).toBe('Plan - krok');
  });

  it('removes a title marker, closed or cut off', () => {
    expect(previewText('<<overlord:title>>Voice input<</overlord:title>> Done.')).toBe('Done.');
    expect(previewText('<<overlord:title>>Voice inp')).toBe('');
  });

  it('is empty for no message', () => {
    expect(previewText(undefined)).toBe('');
  });
});
