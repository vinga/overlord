import { describe, it, expect } from 'vitest';
import { toLiteSnapshot, clampFeedLimit } from '../session/liteSnapshot.js';
import type { ActivityItem, OfficeSnapshot, Session } from '../types.js';

function session(over: Partial<Session> = {}): Session {
  return {
    sessionId: 'sid-1',
    overlordId: 'ovr-1',
    pid: 1,
    startedAt: 10,
    cwd: '/repo',
    state: 'waiting',
    lastActivity: '2026-11-28T10:00:00Z',
    color: 'hsl(1,1%,1%)',
    subagents: [{ agentId: 'a', agentType: 'x', description: 'big' }],
    model: 'claude',
    inputTokens: 123456,
    ...over,
  } as Session;
}

function snapshot(sessions: Session[], settings: Record<string, unknown> = {}): OfficeSnapshot {
  return {
    rooms: [{ id: 'room', name: 'room', cwd: '/repo', sessions, gitBranch: 'main', pins: [] }],
    updatedAt: new Date().toISOString(),
    platform: 'darwin',
    settings: { disableBackgroundLLM: false, jiraApiToken: '***', ...settings },
    jiraMeta: { 'A-1': { title: 't' } },
    prMeta: {},
  } as unknown as OfficeSnapshot;
}

const message = (role: 'user' | 'assistant', content: string): ActivityItem =>
  ({ kind: 'message', role, content, timestamp: '2026-11-28T10:00:00Z' } as ActivityItem);

type Lite = { lite: boolean; rooms: Array<{ sessions: Array<Record<string, unknown>> } & Record<string, unknown>>; settings: Record<string, unknown> };
const lite = (snap: OfficeSnapshot, limit?: number) => toLiteSnapshot(snap, limit) as unknown as Lite;

describe('toLiteSnapshot', () => {
  it('drops everything the phone does not render', () => {
    const out = lite(snapshot([session()]));
    expect(Object.keys(out).sort()).toEqual(['lite', 'rooms', 'settings']);
    expect(Object.keys(out.rooms[0]).sort()).toEqual(['id', 'name', 'sessions']);
    const s = out.rooms[0].sessions[0];
    for (const gone of ['subagents', 'inputTokens', 'model', 'pid', 'cwd', 'color', 'lastActivity']) {
      expect(s).not.toHaveProperty(gone);
    }
    expect(s).toMatchObject({ sessionId: 'sid-1', overlordId: 'ovr-1', state: 'waiting', startedAt: 10 });
  });

  it('sends only the shared order out of the settings', () => {
    const out = lite(snapshot([session()], {
      roomsListOrder: ['gone', 'room'],
      roomSessionOrder: { room: ['ovr-closed', 'ovr-1'], gone: ['ovr-x'] },
    }));
    expect(out.settings).toEqual({ roomsListOrder: ['room'], roomSessionOrder: { room: ['ovr-1'] } });
  });

  it('leaves out closed sessions, shells, notes, and rooms left empty', () => {
    const snap = snapshot([
      session({ sessionId: 'a', overlordId: 'ovr-a', state: 'closed' }),
      session({ sessionId: 'b', overlordId: 'ovr-b', sessionType: 'raw' }),
      session({ sessionId: 'c', overlordId: 'ovr-c', sessionType: 'note' }),
      session({ sessionId: 'd', overlordId: 'ovr-d' }),
    ]);
    snap.rooms.push({ id: 'empty', name: 'empty', cwd: '/e', sessions: [session({ state: 'closed' })] } as never);
    const out = lite(snap);
    expect(out.rooms).toHaveLength(1);
    expect(out.rooms[0].sessions.map(s => s.sessionId)).toEqual(['d']);
  });

  it('shortens the list preview', () => {
    const s = lite(snapshot([session({ lastMessage: 'x'.repeat(300) })])).rooms[0].sessions[0];
    expect((s.lastMessage as string).length).toBe(140);
  });

  it('is identical for identical state, whatever the snapshot timestamp', () => {
    const a = snapshot([session({ lastMessage: 'hi' })]);
    const b = { ...snapshot([session({ lastMessage: 'hi' })]), updatedAt: 'later' } as OfficeSnapshot;
    expect(JSON.stringify(toLiteSnapshot(a))).toBe(JSON.stringify(toLiteSnapshot(b)));
  });

  it('keeps the tail of the feed and says where it starts', () => {
    const feed = Array.from({ length: 100 }, (_, i) => message('assistant', `m${i}`));
    const s = lite(snapshot([session({ activityFeed: feed })]), 30).rooms[0].sessions[0];
    const items = s.activityFeed as Array<{ content: string }>;
    expect(items).toHaveLength(30);
    expect(items[0].content).toBe('m70');
    expect(s.feedOffset).toBe(70);
    expect(s.feedTruncated).toBe(true);
  });

  it('sends a short feed whole, from offset 0', () => {
    const s = lite(snapshot([session({ activityFeed: [message('user', 'hej')] })])).rooms[0].sessions[0];
    expect(s.feedOffset).toBe(0);
    expect(s).not.toHaveProperty('feedTruncated');
  });

  it('strips tool payloads and shortens tool text', () => {
    const tool = {
      kind: 'tool', toolName: 'Bash', content: 'x'.repeat(5000), inputJson: '{"big":1}', resultJson: 'huge',
      oldString: 'a', newString: 'b', durationMs: 5, timestamp: 't',
    } as ActivityItem;
    const s = lite(snapshot([session({ activityFeed: [tool] })])).rooms[0].sessions[0];
    const [item] = s.activityFeed as Array<Record<string, unknown>>;
    expect(Object.keys(item).sort()).toEqual(['content', 'kind', 'timestamp', 'toolName']);
    expect((item.content as string).length).toBe(200);
  });

  it('keeps visible narration whole and flagged', () => {
    const long = 'step '.repeat(200);
    const narration = { kind: 'thinking', content: long, visible: true, timestamp: 't' } as ActivityItem;
    const hidden = { kind: 'thinking', content: long, timestamp: 't' } as ActivityItem;
    const s = lite(snapshot([session({ activityFeed: [narration, hidden] })])).rooms[0].sessions[0];
    const [a, b] = s.activityFeed as Array<{ content: string; visible?: boolean }>;
    expect(a.content).toBe(long);
    expect(a.visible).toBe(true);
    expect(b.content.length).toBe(200);
    expect(b.visible).toBeUndefined();
  });

  it('keeps message text readable in full', () => {
    const long = 'word '.repeat(1500);
    const s = lite(snapshot([session({ activityFeed: [message('assistant', long)] })])).rooms[0].sessions[0];
    expect((s.activityFeed as Array<{ content: string }>)[0].content).toBe(long);
  });

  it('carries what a question or permission prompt needs', () => {
    const question = { questions: [{ question: 'Go?', options: [{ label: 'Yes' }] }] };
    const s = lite(snapshot([session({
      needsPermission: true, permissionPromptText: 'rm -rf?', pendingQuestion: question,
    } as Partial<Session>)])).rooms[0].sessions[0];
    expect(s).toMatchObject({ needsPermission: true, permissionPromptText: 'rm -rf?', pendingQuestion: question });
  });

  it('folds background work into one flag', () => {
    const idle = lite(snapshot([session()])).rooms[0].sessions[0];
    expect(idle).not.toHaveProperty('liteBackground');
    const waking = lite(snapshot([session({ scheduledWakeupAt: 123 })])).rooms[0].sessions[0];
    expect(waking.liteBackground).toBe(true);
    expect(waking).not.toHaveProperty('scheduledWakeupAt');
  });

  it('carries the star', () => {
    expect(lite(snapshot([session({ starred: true })])).rooms[0].sessions[0].starred).toBe(true);
    expect(lite(snapshot([session()])).rooms[0].sessions[0]).not.toHaveProperty('starred');
  });

  it('marks a hidden room', () => {
    const snap = snapshot([session()]);
    snap.rooms[0].hidden = true;
    expect(lite(snap).rooms[0].hidden).toBe(true);
  });
});

describe('clampFeedLimit', () => {
  it('falls back to the default for junk and clamps the range', () => {
    expect(clampFeedLimit('60')).toBe(60);
    expect(clampFeedLimit(undefined)).toBe(60);
    expect(clampFeedLimit(1)).toBe(20);
    expect(clampFeedLimit(999999)).toBe(2000);
    expect(clampFeedLimit(120.7)).toBe(120);
  });
});
