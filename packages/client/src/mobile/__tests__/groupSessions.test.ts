import { describe, it, expect } from 'vitest';
import { groupSessions, statusOf, findRow } from '../groupSessions';
import type { Room, Session } from '../../types';

let seq = 0;
function session(over: Partial<Session> = {}): Session {
  seq += 1;
  return {
    sessionId: `sid-${seq}`,
    overlordId: `ovr-${seq}`,
    pid: seq,
    startedAt: seq,
    cwd: '/x',
    state: 'waiting',
    lastActivity: '',
    color: '',
    subagents: [],
    review: 'read',
    ...over,
  } as Session;
}
const room = (id: string, sessions: Session[]): Room => ({ id, name: id, cwd: `/${id}`, sessions } as Room);
const identity = <T,>(rooms: T[]) => rooms;
const noOrder = () => [] as string[];

describe('statusOf', () => {
  it('puts a permission prompt and a question ahead of everything', () => {
    expect(statusOf(session({ needsPermission: true, state: 'working' }))).toBe('permission');
    expect(statusOf(session({ pendingQuestion: { questions: [] } }))).toBe('question');
  });

  it('does not treat a stale question as blocking', () => {
    expect(statusOf(session({ pendingQuestion: { questions: [] }, questionStale: true }))).toBe('idle');
  });

  it('separates working, unread and idle', () => {
    expect(statusOf(session({ state: 'working' }))).toBe('working');
    expect(statusOf(session({ state: 'waiting', review: undefined }))).toBe('unread');
    expect(statusOf(session({ state: 'waiting', review: 'read' }))).toBe('idle');
  });
});

describe('groupSessions', () => {
  it('keeps rooms in the order sortRooms returns', () => {
    const a = room('a', [session()]);
    const b = room('b', [session()]);
    const list = groupSessions({ rooms: [a, b], sortRooms: rooms => [...rooms].reverse(), getSessionOrder: noOrder });
    expect(list.rooms.map(r => r.id)).toEqual(['b', 'a']);
  });

  it('orders sessions by the stored desk order', () => {
    const first = session({ proposedName: 'first' });
    const second = session({ proposedName: 'second' });
    const list = groupSessions({
      rooms: [room('a', [first, second])],
      sortRooms: identity,
      getSessionOrder: () => [second.overlordId!, first.overlordId!],
    });
    expect(list.rooms[0].rows.map(r => r.name)).toEqual(['second', 'first']);
  });

  it('pins sessions that block on the user, and still lists them in their room', () => {
    const asking = session({ pendingQuestion: { questions: [] } });
    const list = groupSessions({ rooms: [room('a', [session(), asking])], sortRooms: identity, getSessionOrder: noOrder });
    expect(list.waiting.map(r => r.session.sessionId)).toEqual([asking.sessionId]);
    expect(list.rooms[0].rows).toHaveLength(2);
  });

  it('leaves out shells, notes and closed sessions, but still lists the room', () => {
    const list = groupSessions({
      rooms: [
        { ...room('a', [session({ sessionType: 'raw' }), session({ sessionType: 'note' }), session({ state: 'closed' })]), inactiveCount: 1 } as Room,
        room('b', [session()]),
      ],
      sortRooms: identity,
      getSessionOrder: noOrder,
    });
    expect(list.rooms.map(r => r.id)).toEqual(['a', 'b']);
    expect(list.rooms[0].rows).toEqual([]);
    expect(list.rooms[0].inactiveCount).toBe(1);
  });

  it('skips rooms hidden on the desktop unless a search reaches into them', () => {
    const hidden = { ...room('secret', [session({ proposedName: 'Buried' })]), hidden: true } as Room;
    const rooms = [hidden, room('b', [session()])];
    const plain = groupSessions({ rooms, sortRooms: identity, getSessionOrder: noOrder });
    expect(plain.rooms.map(r => r.id)).toEqual(['b']);
    const searched = groupSessions({ rooms, sortRooms: identity, getSessionOrder: noOrder, query: 'buried' });
    expect(searched.rooms.map(r => r.id)).toEqual(['secret']);
  });

  it('lists a starred session at the top and still in its room', () => {
    const star = session({ proposedName: 'Fav', starred: true });
    const list = groupSessions({ rooms: [room('a', [session(), star])], sortRooms: identity, getSessionOrder: noOrder });
    expect(list.starred.map(r => r.name)).toEqual(['Fav']);
    expect(list.rooms[0].rows.map(r => r.name)).toContain('Fav');
  });

  it('shows a starred session from a hidden room without listing the room', () => {
    const hidden = { ...room('secret', [session({ proposedName: 'Fav', starred: true }), session()]), hidden: true } as Room;
    const list = groupSessions({ rooms: [hidden], sortRooms: identity, getSessionOrder: noOrder });
    expect(list.starred.map(r => r.name)).toEqual(['Fav']);
    expect(list.rooms).toEqual([]);
  });

  it('filters by session name, room name and Jira key', () => {
    const rooms = [
      room('overlord', [session({ proposedName: 'Pin to room' })]),
      room('hub', [session({ proposedName: 'Spike', jiraKeys: ['BACKEND-2780'] })]),
    ];
    const find = (query: string) => groupSessions({ rooms, sortRooms: identity, getSessionOrder: noOrder, query })
      .rooms.flatMap(r => r.rows.map(x => x.name));
    expect(find('pin')).toEqual(['Pin to room']);
    expect(find('OVERLORD')).toEqual(['Pin to room']);
    expect(find('backend-2780')).toEqual(['Spike']);
    expect(find('nothing')).toEqual([]);
  });
});

describe('hidden rooms and closed sessions', () => {
  it('lists hidden rooms apart, so they can be shown again', () => {
    const hidden = { ...room('h', [session()]), hidden: true } as Room;
    const list = groupSessions({ rooms: [hidden, room('v', [])], sortRooms: identity, getSessionOrder: noOrder });
    expect(list.rooms.map(r => r.id)).toEqual(['v']);
    expect(list.hiddenRooms.map(r => r.id)).toEqual(['h']);
  });

  it('marks a closed session as closed', () => {
    expect(statusOf(session({ state: 'closed' }))).toBe('closed');
  });

  it('finds the open session even when it is closed, preferring a live record of its lineage', () => {
    const closed = session({ sessionId: 'old', overlordId: 'ovr-x', state: 'closed', proposedName: 'X' });
    expect(findRow([room('a', [closed])], 'ovr-x')?.status).toBe('closed');
    const live = session({ sessionId: 'new', overlordId: 'ovr-x', proposedName: 'X' });
    expect(findRow([room('a', [closed, live])], 'ovr-x')?.session.sessionId).toBe('new');
    expect(findRow([room('a', [live])], 'missing')).toBeNull();
  });
});

