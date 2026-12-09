// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { queueMergeDraft, takeMergeDraft } from '../mergeDraft';
import { loadDraft } from '../../hooks/draftStore';

afterEach(() => localStorage.clear());
describe('conversation merge draft', () => {
  it('appends context without replacing an unsent draft and consumes it only once', () => {
    queueMergeDraft('target-merge-1', 'Imported context');
    expect(takeMergeDraft('unrelated-session', 'Other draft')).toBe('Other draft');
    const merged = takeMergeDraft('target-merge-1', 'My unsent question');
    expect(merged).toBe('My unsent question\n\nImported context');
    expect(loadDraft('target-merge-1')).toBe(merged);
    expect(takeMergeDraft('target-merge-1', merged)).toBe(merged);
  });
  it('restores pending context after a reload from durable storage', () => {
    localStorage.setItem('overlord.merge-draft.reloaded-target', 'Context saved before reload');
    expect(takeMergeDraft('reloaded-target', '')).toBe('Context saved before reload');
    expect(localStorage.getItem('overlord.merge-draft.reloaded-target')).toBeNull();
  });
});
