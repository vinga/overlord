import { expect, it } from 'vitest';
import { applyLiteUpdate } from '../liteUpdates';
import { settleStates } from '../settleStates';
import { statusOf } from '../../mobile/groupSessions';
import type { OfficeSnapshot, Session } from '../../types';
const open = { sessionId: 'open', state: 'waiting', activityFeed: [{ kind: 'message', content: 'Current conversation' }] } as Session;
const other = { sessionId: 'other', state: 'waiting', starred: true, lastMessage: 'Stored preview' } as Session;
const snapshot = { rooms: [{ id: 'room', sessions: [open, other] }, { id: 'untouched', sessions: [] }], settings: {} } as unknown as OfficeSnapshot;
it('updates a dot without replacing the open conversation, its feed or unrelated rooms', () => {
  const result = applyLiteUpdate(snapshot, { statuses: [{ sessionId: 'other', status: 'working' }] });
  expect(result.rooms[0].sessions[0]).toBe(open);
  expect(result.rooms[0].sessions[0].activityFeed).toBe(open.activityFeed);
  expect(result.rooms[1]).toBe(snapshot.rooms[1]);
  expect(result.rooms[0].sessions[1].lastMessage).toBe('Stored preview');
  expect(statusOf(result.rooms[0].sessions[1])).toBe('working');
  expect(applyLiteUpdate(result, { statuses: [{ sessionId: 'other', status: 'working' }] })).toBe(result);
});
it('replaces a newly opened conversation and clears its old dot-only status', () => {
  const previous = applyLiteUpdate(snapshot, { statuses: [{ sessionId: 'other', status: 'working' }] });
  const loaded = { ...other, review: 'read' as const, activityFeed: [] };
  const result = applyLiteUpdate(previous, { session: loaded });
  expect(result.rooms[0].sessions[1]).toBe(loaded);
  expect(statusOf(result.rooms[0].sessions[1])).toBe('idle');
});

it('does not retain an off-screen working state when opening its completed conversation', () => {
  const previous = applyLiteUpdate(snapshot, { statuses: [{ sessionId: 'other', status: 'idle' }] });
  const active = new Map([['other', { at: 1000, state: 'working' as const }]]);
  settleStates(previous, active, 1000);
  const opened = applyLiteUpdate(previous, { session: { ...other, review: 'read' } });
  expect(settleStates(opened, active, 1001).snapshot.rooms[0].sessions[1].state).toBe('waiting');
});
