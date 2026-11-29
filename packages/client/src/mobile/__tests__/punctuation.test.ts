import { describe, it, expect } from 'vitest';
import { addQuestionMarks } from '../punctuation';

describe('addQuestionMarks', () => {
  it('marks a Polish question', () => {
    expect(addQuestionMarks('czy to działa')).toBe('czy to działa?');
    expect(addQuestionMarks('Dlaczego nie wykrywa znaków zapytania')).toBe('Dlaczego nie wykrywa znaków zapytania?');
    expect(addQuestionMarks('a co z nową sesją')).toBe('a co z nową sesją?');
  });

  it('marks an English question', () => {
    expect(addQuestionMarks('can you check the build')).toBe('can you check the build?');
  });

  it('leaves statements alone', () => {
    expect(addQuestionMarks('popraw testy i wypchnij')).toBe('popraw testy i wypchnij');
    expect(addQuestionMarks('cocktail party')).toBe('cocktail party');
  });

  it('turns a final full stop into a question mark, and keeps "?" and "!"', () => {
    expect(addQuestionMarks('Czy to działa.')).toBe('Czy to działa?');
    expect(addQuestionMarks('czy to działa?')).toBe('czy to działa?');
    expect(addQuestionMarks('czy to działa!')).toBe('czy to działa!');
  });

  it('works sentence by sentence', () => {
    expect(addQuestionMarks('Zrobione. Czy mam wypchnąć')).toBe('Zrobione. Czy mam wypchnąć?');
    expect(addQuestionMarks('Jak to działa. Popraw to.')).toBe('Jak to działa? Popraw to.');
  });

  it('leaves empty text alone', () => {
    expect(addQuestionMarks('')).toBe('');
  });
});
