import { expect, it } from 'vitest';
import { worktreeLabel } from '../worktreeLabel';

it('drops the repo name a worktree folder starts with', () => {
  expect(worktreeLabel('offer-engine-search-plan', 'offer-engine')).toBe('search-plan');
  expect(worktreeLabel('hotfix', 'offer-engine')).toBe('hotfix');
  expect(worktreeLabel('offer-engine', 'offer-engine')).toBe('offer-engine');
});
