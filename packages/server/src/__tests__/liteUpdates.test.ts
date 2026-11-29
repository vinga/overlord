import { describe, expect, it } from 'vitest';
import { prepareLiteUpdate, type LiteUpdateCache } from '../session/liteUpdates.js';
const focused = { sessionId: 'open', overlordId: 'ovr-open', state: 'waiting', review: 'read', starred: true,
  activityFeed: [{ kind: 'message', content: 'Long conversation '.repeat(2000) }] };
const other = { sessionId: 'other', starred: true, state: 'waiting', review: 'read', proposedName: 'Other', lastMessage: 'Old reply' };
const snapshot = (open = focused, background: Record<string, unknown> = other, extra: object[] = []) => ({ lite: true, settings: {}, rooms: [
  { id: 'r', name: 'Project', cwd: '/repo', sessions: [open, background, ...extra] },
] });
describe('incremental phone updates', () => {
  it('sends only a changed starred status, never the open conversation or a background reply', () => {
    const cache: LiteUpdateCache = {};
    const baseline = prepareLiteUpdate(cache, snapshot(), 'ovr-open')!;
    const update = prepareLiteUpdate(cache, snapshot(focused, { ...other, state: 'working', lastMessage: 'Private background reply' }), 'ovr-open')!;
    expect(JSON.parse(update)).toEqual({ type: 'snapshot:lite-update', statuses: [{ sessionId: 'other', status: 'working' }] });
    expect(update.length).toBeLessThan(150);
    expect(update.length).toBeLessThan(baseline.length / 100);
    expect(update).not.toContain('activityFeed');
    expect(update).not.toContain('background reply');
  });
  it('sends nothing for unseen reply changes or activity in unstarred conversations', () => {
    const cache: LiteUpdateCache = {};
    const extra = { sessionId: 'not-starred', state: 'waiting' };
    prepareLiteUpdate(cache, snapshot(focused, other, [extra]), 'ovr-open');
    expect(prepareLiteUpdate(cache, snapshot(focused, { ...other, lastMessage: 'New text' }, [{ ...extra, state: 'working' }]), 'ovr-open')).toBeUndefined();
  });
  it('updates only the focused conversation when its content changes', () => {
    const cache: LiteUpdateCache = {};
    prepareLiteUpdate(cache, snapshot(), 'ovr-open');
    const changed = { ...focused, activityFeed: [{ kind: 'message', content: 'New reply' }] };
    expect(JSON.parse(prepareLiteUpdate(cache, snapshot(changed), 'ovr-open')!)).toEqual({ type: 'snapshot:lite-update', session: changed });
  });
  it('refreshes the baseline when switching views, reconnecting, or changing the roster', () => {
    const cache: LiteUpdateCache = {};
    prepareLiteUpdate(cache, snapshot(), 'ovr-open');
    expect(JSON.parse(prepareLiteUpdate(cache, snapshot(), undefined)!).type).toBe('snapshot');
    expect(JSON.parse(prepareLiteUpdate(cache, snapshot(), 'ovr-open')!).type).toBe('snapshot');
    expect(JSON.parse(prepareLiteUpdate(cache, snapshot(focused, { ...other, proposedName: 'Renamed' }), 'ovr-open')!).type).toBe('snapshot');
    expect(JSON.parse(prepareLiteUpdate(cache, snapshot(), 'ovr-open', true)!).type).toBe('snapshot');
  });
  it.each([
    [{ ...other, needsPermission: true }, 'permission'],
    [{ ...other, pendingQuestion: { questions: ['question text'] } }, 'question'],
    [{ ...other, liteBackground: true }, 'background'],
    [{ ...other, review: undefined }, 'unread'],
  ])('encodes attention states without sending prompts or task details', (session, expected) => {
    const cache: LiteUpdateCache = {};
    prepareLiteUpdate(cache, snapshot(), 'ovr-open');
    const update = prepareLiteUpdate(cache, snapshot(focused, session), 'ovr-open')!;
    expect(JSON.parse(update).statuses).toEqual([{ sessionId: 'other', status: expected }]);
    expect(update).not.toContain('question text');
  });
});
