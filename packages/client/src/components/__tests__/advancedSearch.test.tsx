// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdvancedSearchPopup } from '../AdvancedSearchPopup';
import { matchKind, occurrences, searchAge } from '../../lib/search';
import type { ActivityItem, OfficeSnapshot, Session } from '../../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session = (id: string, name: string, extra: Partial<Session> = {}) => ({ sessionId: id, proposedName: name, state: 'waiting', ...extra }) as unknown as Session;
const snapshot = { rooms: [{ id: 'r1', name: 'room', sessions: [
  session('s1', 'Chat about fonts'),
  session('s2', 'Locating the config', { jiraKeys: ['X-1'] }),
  session('s3', 'Other'),
] }] } as unknown as OfficeSnapshot;
const feed: Record<string, ActivityItem[]> = {
  s1: [
    { kind: 'message', role: 'assistant', content: 'I am locating the file now', timestamp: new Date().toISOString() } as ActivityItem,
    { kind: 'message', role: 'user', content: 'stop locating', timestamp: new Date().toISOString() } as ActivityItem,
    { kind: 'thinking', content: 'locating things' } as ActivityItem,
  ],
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/archive/search')) {
      return { ok: true, json: async () => ({ truncated: false, entries: [{ entry: { sessionId: 'a1', name: 'Locating old logs', archivedAt: new Date().toISOString() }, matches: [] }] }) };
    }
    if (url.startsWith('/api/search')) return { ok: true, json: async () => ({ sessions: Object.entries(feed).map(([sessionId, items]) => ({ sessionId, items })) }) };
    return { ok: true, json: async () => ({}) };
  }));
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

async function open(query = 'locating') {
  await act(async () => { root.render(<AdvancedSearchPopup snapshot={snapshot} customNames={{}} onSelectSession={vi.fn()} onOpenArchive={vi.fn()} onClose={vi.fn()} initialQuery={query} />); });
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
}
const names = () => [...host.querySelectorAll('[data-result]')].map(e => e.getAttribute('data-result'));
const chip = (id: string) => host.querySelector<HTMLButtonElement>(`[data-filter="${id}"]`)!;
const click = async (el: HTMLElement) => {
  await act(async () => { el.click(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
};

describe('search helpers', () => {
  it('names the place of a hit', () => {
    expect(matchKind({ kind: 'tool', toolName: 'JIRA', content: '' } as ActivityItem)).toBe('ticket');
    expect(matchKind({ kind: 'tool', toolName: 'Bash', content: '' } as ActivityItem)).toBe('tool');
    expect(matchKind({ kind: 'message', role: 'user', content: '' } as ActivityItem)).toBe('you');
    expect(matchKind({ kind: 'message', role: 'assistant', content: '' } as ActivityItem)).toBe('agent');
    expect(matchKind({ kind: 'thinking', content: '' } as ActivityItem)).toBe('thinking');
  });
  it('finds every occurrence, any case', () => {
    expect(occurrences('Locating and relocating', 'locat')).toEqual([[0, 5], [15, 20]]);
    expect(occurrences('none', 'x')).toEqual([]);
  });
  it('gives days, then a date, instead of thousands of hours', () => {
    const now = Date.parse('2026-12-21T10:00:00Z');
    expect(searchAge('2026-12-21T09:30:00Z', now)).toBe('30m ago');
    expect(searchAge('2026-12-18T10:00:00Z', now)).toBe('3d ago');
    expect(searchAge('2026-09-18T10:00:00Z', now)).toBe('18 Sep');
    expect(searchAge('2025-09-18T10:00:00Z', now)).toBe('18 Sep 2025');
  });
});

describe('AdvancedSearchPopup', () => {
  it('finds a session by its name, marks the match and lists it first', async () => {
    await open();
    expect(names()).toEqual(['Locating the config', 'Chat about fonts']);
    const hit = host.querySelector('[data-result="Locating the config"]')!;
    expect(hit.querySelector('strong')!.textContent).toBe('Locating');
    expect(hit.querySelector('[data-title-hit]')).not.toBeNull();
    expect(host.querySelector('[data-result="Chat about fonts"] [data-title-hit]')).toBeNull();
  });

  it('chips carry counts and filter by where the match sits', async () => {
    await open();
    expect(chip('all').textContent).toBe('All4');
    expect(chip('title').textContent).toBe('Titles1');
    expect(chip('you').textContent).toBe('You1');
    expect(chip('ticket').disabled).toBe(true);
    await click(chip('title'));
    expect(names()).toEqual(['Locating the config']);
    await click(chip('thinking'));
    expect(names()).toEqual(['Chat about fonts']);
    expect(host.querySelectorAll('[data-result="Chat about fonts"] [role="button"]')).toHaveLength(2); // header + 1 fragment
    expect(localStorage.getItem('overlord:searchFilter')).toBe('thinking');
  });

  it('the Archived chip adds archived sessions, also by name alone', async () => {
    await open();
    expect(names()).not.toContain('Locating old logs');
    await click(chip('archived'));
    expect(chip('archived').getAttribute('aria-pressed')).toBe('true');
    expect(names()).toContain('Locating old logs');
    expect(chip('title').textContent).toBe('Titles2');
  });
});
