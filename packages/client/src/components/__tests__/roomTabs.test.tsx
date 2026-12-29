// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RoomTabs } from '../RoomTabs';
import type { Room } from '../../types';

const room: Room = { id: 'project', name: 'Project', cwd: '/project', sessions: [] };
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('room chip navigation', () => {
  it('keeps the last visible room reachable and hides it without opening its details', () => {
    const onHide = vi.fn();
    const onOpenRoom = vi.fn();
    act(() => root.render(<RoomTabs rooms={[room]} scrollRef={{ current: null }} onMove={vi.fn()}
      onHide={onHide} onOpenRoom={onOpenRoom} />));
    const hide = container.querySelector<HTMLButtonElement>('[aria-label="Hide room Project"]');
    expect(hide).not.toBeNull();
    act(() => hide!.click());
    expect(onHide).toHaveBeenCalledWith('project', '/project');
    expect(onOpenRoom).not.toHaveBeenCalled();
  });

  it('counts all live, closed and archived sessions even when the list is filtered', () => {
    act(() => root.render(<RoomTabs rooms={[room]} scrollRef={{ current: null }} onMove={vi.fn()}
      sessionCounts={{ project: 7 }} archiveCounts={{ project: 12 }} />));
    expect(container.querySelector('button')?.title).toContain('19 sessions total');
  });

  it('folds a room\'s session list and remembers it', () => {
    localStorage.removeItem('overlord:roomTabsCollapsed');
    const withSession = { ...room, sessions: [{ sessionId: 's1', proposedName: 'Astra', state: 'waiting', cwd: '/project', pid: 1, lastActivity: '' } as unknown as Room['sessions'][number]] };
    const onOpenRoom = vi.fn();
    act(() => root.render(<RoomTabs rooms={[withSession]} scrollRef={{ current: null }} onMove={vi.fn()}
      showSessions onOpenRoom={onOpenRoom} />));
    expect(container.textContent).toContain('Astra');
    const fold = container.querySelector<HTMLButtonElement>('[aria-label="Collapse Project"]')!;
    act(() => fold.click());
    expect(container.textContent).not.toContain('Astra');
    expect(onOpenRoom).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('overlord:roomTabsCollapsed')!)).toEqual(['project']);
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Expand Project"]')!.click());
    expect(container.textContent).toContain('Astra');
  });
});

describe('search match text', () => {
  it('shows the text around the match under the session, with the query marked', () => {
    localStorage.removeItem('overlord:roomTabsCollapsed');
    const withSession = { ...room, sessions: [{ sessionId: 's1', proposedName: 'Astra', state: 'waiting', cwd: '/project', pid: 1, lastActivity: '' } as unknown as Room['sessions'][number]] };
    const onSelectSession = vi.fn();
    act(() => root.render(<RoomTabs rooms={[withSession]} scrollRef={{ current: null }} onMove={vi.fn()}
      showSessions onSelectSession={onSelectSession} matchQuery="Mikrofon"
      matchSources={{ s1: ['you'] }} matchSnippets={{ s1: [{ source: 'you', text: '…is the mikrofon still muted…' }] }} />));
    const snippet = container.querySelector<HTMLElement>('[data-match-snippet]')!;
    expect(snippet.dataset.source).toBe('you');
    expect(snippet.textContent).toBe('…is the mikrofon still muted…');
    expect(snippet.querySelector('strong')?.textContent).toBe('mikrofon');
    act(() => snippet.click());
    expect(onSelectSession).toHaveBeenCalled();
  });
});

describe('session groups', () => {
  const s = (id: string, name: string, group?: string) =>
    ({ sessionId: id, proposedName: name, state: 'waiting', cwd: '/project', pid: 1, lastActivity: '', color: 'hsl(30, 75%, 55%)', ...(group ? { group } : {}) } as unknown as Room['sessions'][number]);

  it('marks a session whose views wait on the user, with the count', () => {
    const r = { ...room, sessions: [{ ...s('a', 'Asks'), viewAttention: 3 }, s('b', 'Quiet')] };
    act(() => root.render(<RoomTabs rooms={[r]} scrollRef={{ current: null }} onMove={vi.fn()} showSessions />));
    const badges = [...container.querySelectorAll('[data-view-attention]')];
    expect(badges.map(b => b.textContent)).toEqual(['3']);
    expect(badges[0].getAttribute('title')).toBe('3 waiting for you in Views');
    expect(badges[0].closest('button')!.textContent).toContain('Asks');
  });

  it('lists ungrouped sessions first, then foldable groups', () => {
    localStorage.removeItem('overlord:roomTabsGroupsCollapsed');
    const r = { ...room, sessions: [s('a', 'Astra', 'Infra'), s('b', 'Bolt'), s('c', 'Cora', 'Infra')] };
    act(() => root.render(<RoomTabs rooms={[r]} scrollRef={{ current: null }} onMove={vi.fn()} showSessions />));
    const names = [...container.querySelectorAll('[class*="sessionName"]')].map(n => n.textContent);
    expect(names).toEqual(['Bolt', 'Astra', 'Cora']);
    const head = container.querySelector<HTMLButtonElement>('[aria-label="Collapse group Infra"]')!;
    expect(head.textContent).toContain('2');
    act(() => head.click());
    expect(container.textContent).not.toContain('Astra');
    expect(container.textContent).toContain('Bolt');
    expect(JSON.parse(localStorage.getItem('overlord:roomTabsGroupsCollapsed')!)).toEqual(['project\u0001Infra']);
  });

  it('spawns into a group from its "+", but not into Inactive', () => {
    const onNewSession = vi.fn();
    const closed = { ...s('x', 'Xeno'), state: 'closed' } as Room['sessions'][number];
    const r = { ...room, sessions: [s('a', 'Astra', 'Infra'), closed] };
    act(() => root.render(<RoomTabs rooms={[r]} scrollRef={{ current: null }} onMove={vi.fn()} showSessions includeClosed
      onNewSession={onNewSession} onOpenRoom={vi.fn()} />));
    expect(container.querySelector('[aria-label="New session in group Inactive"]')).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="New session in group Infra"]')!.click());
    expect(onNewSession).toHaveBeenCalledWith('/project', 'Infra');
  });

  it('files ungrouped closed sessions under Inactive, after all groups', () => {
    localStorage.removeItem('overlord:roomTabsGroupsCollapsed');
    const closed = (id: string, name: string, group?: string) => ({ ...s(id, name, group), state: 'closed' }) as Room['sessions'][number];
    const r = { ...room, sessions: [closed('x', 'Xeno'), s('a', 'Astra', 'Infra'), closed('y', 'Yara', 'Infra'), s('b', 'Bolt')] };
    act(() => root.render(<RoomTabs rooms={[r]} scrollRef={{ current: null }} onMove={vi.fn()} showSessions />));
    const names = [...container.querySelectorAll('[class*="sessionName"]')].map(n => n.textContent);
    expect(names).toEqual(['Bolt', 'Astra', 'Yara', 'Xeno']);
    const heads = [...container.querySelectorAll('[class*="groupName"]')].map(n => n.textContent);
    expect(heads).toEqual(['Infra', 'Inactive']);
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Collapse group Inactive"]')!.click());
    expect(container.textContent).not.toContain('Xeno');
    expect(container.textContent).toContain('Yara');
  });

  it('files a session under a group from its right-click menu', () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{}')));
    vi.stubGlobal('fetch', fetchMock);
    const r = { ...room, sessions: [s('a', 'Astra', 'Infra'), s('b', 'Bolt')] };
    act(() => root.render(<RoomTabs rooms={[r]} scrollRef={{ current: null }} onMove={vi.fn()} showSessions />));
    const bolt = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Bolt'))!;
    act(() => { bolt.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 })); });
    const item = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent === text)!;
    act(() => item('Move to group…').click());
    act(() => item('Infra').click());
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/b/group', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ group: 'Infra' }) }));
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });
});

describe('session menu on a row', () => {
  const s = (id: string, name: string, extra: object = {}) =>
    ({ sessionId: id, overlordId: `ovr-${id}`, proposedName: name, state: 'waiting', cwd: '/project', pid: 1, lastActivity: '', color: 'hsl(30, 75%, 55%)', ...extra } as unknown as Room['sessions'][number]);
  const items = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  const item = (text: string) => items().find(b => b.textContent === text);
  const more = (name: string) => container.querySelector<HTMLElement>(`[aria-label="Options for ${name}"]`)!;
  const actions = () => ({ onClose: vi.fn(), onArchive: vi.fn(), onDelete: vi.fn(), onClone: vi.fn(), onResume: vi.fn() });
  const render = (sessions: Room['sessions'], sessionActions: ReturnType<typeof actions>, onSelectSession = vi.fn(), onOpenRoom = vi.fn()) => {
    const r = { ...room, sessions };
    act(() => root.render(<RoomTabs rooms={[r]} allRooms={[r]} scrollRef={{ current: null }} onMove={vi.fn()} showSessions
      sessionActions={sessionActions} onSelectSession={onSelectSession} onOpenRoom={onOpenRoom} />));
    return { onSelectSession, onOpenRoom };
  };
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))));
  });

  it('closes and archives the row\'s session from "⋯" without opening it', () => {
    const a = actions();
    const { onSelectSession, onOpenRoom } = render([s('a', 'Astra'), s('b', 'Bolt')], a);
    act(() => more('Bolt').click());
    expect(items().slice(0, 2).map(b => b.textContent)).toEqual(['Close', 'Archive']);
    act(() => item('Close')!.click());
    expect(a.onClose).toHaveBeenCalledWith('b');
    expect(document.querySelector('[role="menu"]')).toBeNull();
    act(() => more('Astra').click());
    act(() => item('Archive')!.click());
    expect(a.onArchive).toHaveBeenCalledWith('a');
    expect(onSelectSession).not.toHaveBeenCalled();
    expect(onOpenRoom).not.toHaveBeenCalled();
  });

  it('asks for a second click before deleting', () => {
    const a = actions();
    render([s('a', 'Astra')], a);
    act(() => more('Astra').click());
    act(() => item('Delete')!.click());
    expect(a.onDelete).not.toHaveBeenCalled();
    act(() => item('Delete for good?')!.click());
    expect(a.onDelete).toHaveBeenCalledWith('a');
  });

  it('deletes every session in Inactive after a confirm, and none filed under a group', () => {
    const a = actions();
    render([s('a', 'Astra'), s('x', 'Xeno', { state: 'closed' }), s('y', 'Yara', { state: 'closed', group: 'Infra' }), s('z', 'Zed', { state: 'closed' })], a);
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Options for group Inactive"]')!.click());
    act(() => items()[0].click());
    expect(a.onDelete).not.toHaveBeenCalled();
    expect([...document.querySelectorAll('[role="menu"] li')].map(n => n.textContent)).toEqual(['Xeno', 'Zed']);
    act(() => item('Delete 2 sessions for good')!.click());
    expect(a.onDelete.mock.calls).toEqual([['x'], ['z']]);
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('spares a session that left Inactive while the confirm was open', () => {
    const a = actions();
    render([s('x', 'Xeno', { state: 'closed' }), s('z', 'Zed', { state: 'closed' })], a);
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Options for group Inactive"]')!.click());
    act(() => items()[0].click());
    render([s('x', 'Xeno'), s('z', 'Zed', { state: 'closed' })], a);
    act(() => item('Delete 2 sessions for good')!.click());
    expect(a.onDelete.mock.calls).toEqual([['z']]);
  });

  it('leaves out Close for a closed session and Archive for a shell', () => {
    render([s('a', 'Astra', { state: 'closed' }), s('b', 'Bolt', { sessionType: 'raw' })], actions());
    act(() => more('Astra').click());
    expect(item('Close')).toBeUndefined();
    expect(item('Archive')).toBeDefined();
    act(() => more('Astra').click());
    act(() => more('Bolt').click());
    expect(item('Close')).toBeDefined();
    expect(item('Archive')).toBeUndefined();
  });

  it('toggles from "⋯", closes on Escape, and ignores scrolling elsewhere', () => {
    render([s('a', 'Astra')], actions());
    const press = () => act(() => { more('Astra').dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); more('Astra').click(); });
    const open = () => document.querySelector('[role="menu"]') !== null;
    press(); expect(open()).toBe(true);
    press(); expect(open()).toBe(false);
    press();
    const feed = document.body.appendChild(document.createElement('div'));
    act(() => { feed.dispatchEvent(new Event('scroll')); });
    expect(open()).toBe(true);
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(open()).toBe(false);
    feed.remove();
  });
});
