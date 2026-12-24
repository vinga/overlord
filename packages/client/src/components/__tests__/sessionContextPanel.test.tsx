// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionContextPanel } from '../SessionContextPanel';
import type { Room, Session } from '../../types';
import { setPrMeta } from '../../hooks/usePrMeta';

const room: Room = { id: 'project', name: 'Project', cwd: '/project', sessions: [] };
const session = {
  sessionId: 's1', overlordId: 'ovr-1', proposedName: 'Worker', cwd: '/project',
  jiraKeys: ['ABC-12'], prRefs: ['org/repo#34'],
  pins: [{ id: 'p1', kind: 'link', title: 'Design', url: 'https://example.com/design', createdAt: 0 }],
  latestPlan: { artifactId: 'a1', title: 'Implementation', status: 'active', updatedAt: '2026-11-09T10:00:00Z' },
} as Session;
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

describe('workspace context', () => {
  const fill = (input: HTMLInputElement, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  it.each([
    ['Add ticket', 'Ticket key or URL', 'abc-123', 'https://jira.example.com/browse/ABC-123', 'ticket'],
    ['Add ticket', 'Ticket key or URL', 'https://jira.example.com/browse/ABC-456', 'https://jira.example.com/browse/ABC-456', 'ticket'],
    ['Add PR', 'PR URL or owner/repo#123', 'org/repo#42', 'https://github.com/org/repo/pull/42', 'pr'],
    ['Add PR', 'PR URL or owner/repo#123', 'https://github.com/org/repo/pull/43', 'https://github.com/org/repo/pull/43', 'pr'],
  ])('manually pins %s from %s input %s', async (label, inputLabel, value, url, kind) => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, json: async () => ({ questions: [], starred: [] }) }));
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => root.render(<SessionContextPanel session={{ ...session, latestPlan: undefined }} room={room} jiraBaseUrl="https://jira.example.com/" />));
    act(() => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
    const input = container.querySelector<HTMLInputElement>(`input[aria-label="${inputLabel}"]`)!;
    fill(input, value);
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(fetchMock).toHaveBeenCalledWith('/api/pins', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ overlordId: 'ovr-1', level: 'session', url, kind }),
    }));
    expect(container.querySelector(`input[aria-label="${inputLabel}"]`)).toBeNull();
  });

  it('explains how to pin a ticket key when no Jira base URL is configured', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, json: async () => ({ questions: [], starred: [] }) }));
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => root.render(<SessionContextPanel session={{ ...session, latestPlan: undefined }} room={room} />));
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Add ticket"]')!.click());
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Ticket key or URL"]')!;
    fill(input, 'ABC-123');
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('full ticket URL');
    expect(fetchMock.mock.calls.some(call => String(call[0]) === '/api/pins')).toBe(false);
    expect(input.value).toBe('ABC-123');
  });

  it('shows the selected session ticket, PR, plan card and pins; the plan body opens in a dialog', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ artifact: { body: '# Steps\nBuild the feature. <script>bad()</script>' } }) })));
    await act(async () => root.render(<SessionContextPanel session={{ ...session, prRefsAuthored: ['org/repo#34'] }} room={room} jiraBaseUrl="https://jira.example.com" />));
    expect(container.querySelector('a[href="https://jira.example.com/browse/ABC-12"]')).not.toBeNull();
    expect(container.querySelector('a[href="https://github.com/org/repo/pull/34"]')).not.toBeNull();
    expect(container.querySelector('a[href="https://example.com/design"]')).not.toBeNull();
    // The card shows the title only; the body lives in the dialog.
    expect(container.textContent).not.toContain('Build the feature.');
    act(() => { container.querySelector<HTMLButtonElement>('button[title="Open plan"]')!.click(); });
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Build the feature.');
    expect(dialog.querySelector('script')).toBeNull();
  });

  it('reserves an empty space for a selected room and clears the session context', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ artifact: { body: 'Old plan' } }) })));
    await act(async () => root.render(<SessionContextPanel session={session} room={room} />));
    act(() => root.render(<SessionContextPanel session={null} room={room} />));
    const reserved = container.querySelector('[aria-label="Reserved context for room Project"]');
    expect(reserved).not.toBeNull();
    expect(reserved?.textContent).toBe('');
    expect(container.textContent).not.toContain('Old plan');
    expect(container.querySelector('[aria-label="Ticket"]')).toBeNull();
  });

  it('lists tickets in session order and moves one up via the ticket-order API', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, json: async () => ({ artifact: { body: '' } }) }));
    vi.stubGlobal('fetch', fetchMock);
    const two = { ...session, jiraKeys: ['ABC-12', 'ABC-13'] } as Session;
    await act(async () => root.render(<SessionContextPanel session={two} room={room} jiraBaseUrl="https://jira.example.com" />));
    const links = [...container.querySelectorAll('[aria-label="Ticket"] a')].map(a => a.getAttribute('href'));
    expect(links).toEqual(['https://jira.example.com/browse/ABC-12', 'https://jira.example.com/browse/ABC-13']);
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Move ABC-12 up"]')!.disabled).toBe(true);
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Move ABC-13 up"]')!.click(); });
    const call = fetchMock.mock.calls.find(c => String(c[0]).includes('/ticket-order'))!;
    expect(call[0]).toBe('/api/sessions/s1/ticket-order');
    expect(JSON.parse(String(call[1]!.body))).toEqual({ keys: ['ABC-13', 'ABC-12'] });
    const after = [...container.querySelectorAll('[aria-label="Ticket"] a')].map(a => a.getAttribute('href'));
    expect(after[0]).toBe('https://jira.example.com/browse/ABC-13');
  });
});

describe('own vs mentioned PRs', () => {
  const prHrefs = () => [...container.querySelectorAll('[aria-label="Pull requests"] a')]
    .map(a => a.getAttribute('href')).filter(h => h?.includes('/pull/'));
  const toggle = () => container.querySelector<HTMLButtonElement>('[aria-label="Pull requests"] button[aria-expanded]');
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ waitingOn: [] }) })));
    setPrMeta({
      'org/repo#1': { title: 'ABC-12 Fix the thing', state: 'OPEN', headRef: 'ABC-12-fix' },
      'org/repo#2': { title: 'XYZ-9 Something else', state: 'MERGED', headRef: 'XYZ-9-other' },
      'org/repo#3': { title: 'No ticket', state: 'OPEN', headRef: 'my-branch' },
      'org/repo#4': { title: 'Authored', state: 'OPEN', headRef: 'other' },
    });
  });
  afterEach(() => setPrMeta({}));

  it('keeps authored, pushed and ticket-named PRs as own and folds the rest into Mentioned', async () => {
    const s = { ...session, latestPlan: undefined, prRefs: ['org/repo#1', 'org/repo#2', 'org/repo#3'],
      prRefsAuthored: ['org/repo#4'], branches: ['org/repo:my-branch'] } as Session;
    await act(async () => root.render(<SessionContextPanel session={s} room={room} />));
    expect(prHrefs()).toEqual(['https://github.com/org/repo/pull/1', 'https://github.com/org/repo/pull/3']);
    expect(toggle()!.textContent).toContain('Mentioned · 1');
    act(() => toggle()!.click());
    expect(prHrefs()).toContain('https://github.com/org/repo/pull/2');
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Pin org/repo#2 as this session\'s PR"]')!.click(); });
    expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/pins', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ overlordId: 'ovr-1', url: 'https://github.com/org/repo/pull/2', kind: 'pr', level: 'session' }),
    }));
  });

  it("treats the room PR as a mention when its branch is another ticket's", async () => {
    const r = { ...room, gitBranch: 'XYZ-9-other', pullRequest: { number: 7, url: 'https://github.com/org/repo/pull/7', title: 'XYZ-9', state: 'MERGED', isDraft: false } } as Room;
    const s = { ...session, latestPlan: undefined, prRefs: [] } as Session;
    await act(async () => root.render(<SessionContextPanel session={s} room={r} />));
    expect(prHrefs()).toEqual([]);
    expect(toggle()!.textContent).toContain('Mentioned · 1');
    act(() => root.render(<SessionContextPanel session={s} room={{ ...r, gitBranch: 'ABC-12-work' }} />));
    expect(prHrefs()).toEqual(['https://github.com/org/repo/pull/7']);
    expect(toggle()).toBeNull();
  });

  it('a PR pinned to the session leaves Mentioned', async () => {
    const s = { ...session, latestPlan: undefined, prRefs: ['org/repo#2'],
      pins: [{ id: 'p9', kind: 'pr', title: '#2', url: 'https://github.com/org/repo/pull/2', createdAt: 0 }] } as Session;
    await act(async () => root.render(<SessionContextPanel session={s} room={room} />));
    expect(prHrefs()).toEqual(['https://github.com/org/repo/pull/2']);
    expect(toggle()).toBeNull();
  });
});
