import { expect, it } from 'vitest';
import { applyReadReceipt, sessionReadKey } from '../sessionRead';
import type { OfficeSnapshot, Session } from '../../types';
const session = { sessionId: 's', state: 'waiting', lastMessage: 'First reply', liteStatus: 'unread' } as Session;
const snapshot = (s = session) => ({ rooms: [{ id: 'r', sessions: [s] }] } as unknown as OfficeSnapshot);
it('updates both the persisted review display and a cached unread dot', () => {
  const next = applyReadReceipt(snapshot(), 's', sessionReadKey(session));
  expect(next.rooms[0].sessions[0]).toMatchObject({ review: 'read', liteStatus: 'idle' });
});
it('ignores a late acknowledgement for an older reply', () => {
  const next = snapshot({ ...session, lastMessage: 'New unseen reply' });
  expect(applyReadReceipt(next, 's', sessionReadKey(session))).toBe(next);
});
