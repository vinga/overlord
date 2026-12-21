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
    ({ sessionId: id, proposedName: name, state: 'waiting', cwd: '/project', pid: 1, lastActivity: '', ...(group ? { group } : {}) } as unknown as Room['sessions'][number]);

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
    const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent === 'Infra')!;
    act(() => item.click());
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/b/group', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ group: 'Infra' }) }));
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });
});
