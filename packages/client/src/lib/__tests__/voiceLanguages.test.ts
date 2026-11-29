import { describe, expect, it } from 'vitest';
import { languageLabel, parseLanguages } from '../voiceConfig';

describe('parseLanguages', () => {
  it('labels by the primary subtag', () => {
    expect(parseLanguages('en-US, pl-PL, de-DE')).toEqual([
      { code: 'en-US', label: 'EN' }, { code: 'pl-PL', label: 'PL' }, { code: 'de-DE', label: 'DE' },
    ]);
  });

  it('keeps the full tag when two variants of one language are listed', () => {
    expect(parseLanguages('en-US, en-GB, pl').map(l => l.label)).toEqual(['en-US', 'en-GB', 'PL']);
  });

  it('falls back to English and Polish when empty, and drops repeats', () => {
    expect(parseLanguages('').map(l => l.code)).toEqual(['en-US', 'pl-PL']);
    expect(parseLanguages(undefined).map(l => l.code)).toEqual(['en-US', 'pl-PL']);
    expect(parseLanguages('pl-PL, PL-pl').map(l => l.code)).toEqual(['pl-PL']);
  });
});

describe('languageLabel', () => {
  it('labels a tag missing from the list by its primary subtag', () => {
    expect(languageLabel('fr-FR', parseLanguages('en-US'))).toBe('FR');
    expect(languageLabel('en-us', parseLanguages('en-US'))).toBe('EN');
  });
});
