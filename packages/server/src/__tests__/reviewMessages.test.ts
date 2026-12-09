import { describe, expect, it, vi } from 'vitest';
import type { ActivityItem } from '../types.js';

vi.mock('../session/sessionStore.js', () => ({ sessionStore: { patchBySessionId: vi.fn() } }));
import { reviewAfterMessages, readReview, saveReview } from '../ai/taskStorage.js';
import { sessionStore } from '../session/sessionStore.js';
import { StateManager } from '../session/stateManager.js';

const reply: ActivityItem = { kind: 'message', role: 'assistant', timestamp: '2026-11-28T10:00:00Z', content: 'Completed the task.' };
describe('read state across restart', () => {
  it('does not clear read when the terminal sends startup/status input', () => {
    const session = { state: 'waiting', review: 'read', activityFeed: [reply] };
    const context = { sessions: new Map([['session', session]]), onChange: vi.fn() };
    const before = vi.mocked(sessionStore.patchBySessionId).mock.calls.length;
    StateManager.prototype.clearHintOnInput.call(context as never, 'session');
    expect(session.review).toBe('read');
    expect(session.state).toBe('working');
    expect(vi.mocked(sessionStore.patchBySessionId).mock.calls).toHaveLength(before);
  });
  it('keeps a read conversation read after persistence and startup terminal activity', () => {
    const marked = reviewAfterMessages({ review: 'read' }, [reply]);
    expect(marked.reviewMessageKey).toHaveLength(64);
    saveReview('session', marked);
    expect(sessionStore.patchBySessionId).toHaveBeenCalledWith('session', expect.objectContaining(marked));
    const restored = readReview({ review: 'read', reviewMessageKey: marked.reviewMessageKey } as never);
    const afterRedraw = reviewAfterMessages(restored, [reply, { kind: 'tool', content: 'Terminal redraw', timestamp: '2026-11-28T11:00:00Z' }]);
    expect(afterRedraw).toEqual(marked);
    expect(reviewAfterMessages(afterRedraw, undefined)).toEqual(marked);
  });
  it('marks a new assistant message unread even if the final worker state stays waiting', () => {
    const marked = reviewAfterMessages({ review: 'read' }, [reply]);
    expect(reviewAfterMessages(marked, [reply, { ...reply, timestamp: '2026-11-28T11:00:00Z', content: 'A new response.' }])).toEqual({});
  });
  it('recognizes a new turn even when the new response repeats the same text', () => {
    const marked = reviewAfterMessages({ review: 'read' }, [reply]);
    expect(reviewAfterMessages(marked, [{ ...reply, timestamp: '2026-11-28T11:00:00Z' }])).toEqual({});
  });
  it('migrates existing read and legacy acknowledged markers without marking them unread', () => {
    for (const record of [{ review: 'read' }, { acknowledged: true }]) {
      expect(reviewAfterMessages(readReview(record as never), [reply]).review).toBe('read');
    }
  });
  it('does not mark an unread conversation as read during startup', () => {
    expect(reviewAfterMessages({}, [reply])).toEqual({});
  });
});

describe('auto-resume ownership', () => {
  it('includes captured PTYs even when an older spawn saved them as plain', () => {
    const context = { sessions: new Map([
      ['embedded', { sessionId: 'embedded', overlordId: 'ovr-embedded', cwd: '/repo', state: 'closed', sessionType: 'embedded' }],
      ['api', { sessionId: 'api', overlordId: 'ovr-api', cwd: '/repo', state: 'closed', sessionType: 'plain' }],
      ['external', { sessionId: 'external', overlordId: 'ovr-external', cwd: '/repo', state: 'closed', sessionType: 'plain' }],
    ]) };
    expect(StateManager.prototype.getPtySessionsToResume.call(context as never).map(s => s.sessionId)).toEqual(['embedded']);
    expect(StateManager.prototype.getPtySessionsToResume.call(context as never, new Set(['ovr-api'])).map(s => s.sessionId)).toEqual(['embedded', 'api']);
  });
});
