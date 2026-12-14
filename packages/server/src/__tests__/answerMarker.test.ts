import { describe, it, expect } from 'vitest';
import { hasAnswerMarker, stripAnswerMarker } from '../session/answerMarker.js';

describe('answer marker', () => {
  it('detects and strips the marker with its line break', () => {
    expect(hasAnswerMarker('<!--ovr:answer-->\nYes.')).toBe(true);
    expect(hasAnswerMarker('<!-- ovr:answer -->Yes.')).toBe(true);
    expect(hasAnswerMarker('no marker')).toBe(false);
    expect(stripAnswerMarker('<!--ovr:answer-->\nYes.')).toBe('Yes.');
    expect(stripAnswerMarker('<!--ovr:answer-->\r\nYes.')).toBe('Yes.');
    expect(stripAnswerMarker('Intro.\n\n<!--ovr:answer-->\nYes.')).toBe('Intro.\n\nYes.');
    expect(stripAnswerMarker('plain')).toBe('plain');
  });
});
