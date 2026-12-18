// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundProgress, Pin, SessionView } from '../../types';
import { ViewStack } from '../views/ViewStack';
import { dockSummary } from '../ProgressCard';
import { stepsSummary } from '../TodoGroup';
import { TodoList } from '../TodoList';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const step = (id: string, text: string, extra: object = {}) =>
  ({ id: `grp-g-${id}`, url: '', title: text, kind: 'todo' as const, text, owner: 'agent' as const, group: 'g', groupTitle: 'start', ...extra });
const pins = [step('1', '1 Read', { done: true }), step('2', '2 Claim', { skipped: true }), step('3', '3 Plan'),
  { id: 'm', url: '', title: 'Mine', kind: 'todo' as const, text: 'Mine' }];

const running: BackgroundProgress = {
  toolUseId: 't1', taskId: 'b1', description: 'Deploy to dev', status: 'running', lineCount: 3, lastAt: Date.now(),
  startedAt: new Date(Date.now() - 60_000).toISOString(),
  rows: [{ id: 'deploy', label: 'deploy', step: 3, max: 5, message: 'rolling', at: Date.now() }],
};
const finished: BackgroundProgress = {
  toolUseId: 't2', taskId: 'b2', description: 'Run tests', status: 'done', lineCount: 1, rows: [],
  startedAt: new Date(Date.now() - 120_000).toISOString(), endedAt: Date.now() - 30_000,
};
const decisions: SessionView = {
  surfaceId: 'decisions', component: 'Decisions', title: 'Decisions', attention: true, updatedAt: Date.now(), source: 'push',
  data: { items: [{ id: '1', question: 'Keep?', options: [{ key: 'a', label: 'yes' }] }] },
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{"entries":[]}')));
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const ids = () => [...host.querySelectorAll('[data-view-card]')].map(c => c.getAttribute('data-view-card'));
const card = (id: string) => host.querySelector<HTMLElement>(`[data-view-card="${id}"]`)!;

describe('summaries', () => {
  it('names what runs, or counts what ended', () => {
    expect(dockSummary({ allRunning: [running], finished: [finished] })).toBe('1 running · deploy 3/5');
    expect(dockSummary({ allRunning: [], finished: [finished] })).toBe('1 finished');
    expect(dockSummary({ allRunning: [], finished: [] })).toBe('');
  });
  it('gives a step group its next step and count', () => {
    expect(stepsSummary(pins.slice(0, 3))).toBe('3 Plan · 2 of 3');
    expect(stepsSummary([step('1', 'a', { done: true })])).toBe('done · 1 of 1');
  });
});

describe('ViewStack built-in cards', () => {
  it('orders: views, then step groups, then background', () => {
    act(() => root.render(<ViewStack views={[decisions]} overlordId="ovr-1" pins={pins} progress={[running]} sessionId="s1" />));
    expect(ids()).toEqual(['decisions', 'steps:g', 'background']);
    expect(card('steps:g').textContent).toContain('3 Plan · 2 of 3');
    expect(card('background').textContent).toContain('1 running · deploy 3/5');
  });

  it('shows with no agent views at all, and nothing without any card', () => {
    act(() => root.render(<ViewStack views={undefined} overlordId="ovr-1" pins={pins} />));
    expect(ids()).toEqual(['steps:g']);
    act(() => root.render(<ViewStack views={undefined} overlordId="ovr-1" pins={[pins[3]]} progress={[]} sessionId="s1" />));
    expect(host.innerHTML).toBe('');
  });

  it('background is open while something runs; a fold by the user stays', () => {
    act(() => root.render(<ViewStack views={[]} overlordId="ovr-1" progress={[running, finished]} sessionId="s1" />));
    expect(card('background').getAttribute('data-open')).toBe('true');
    expect(card('background').querySelector('[data-progress-card="t1"]')).not.toBeNull();
    // Finished lines fold while something runs.
    expect(card('background').querySelector('[data-progress-card="t2"]')).toBeNull();
    expect(card('background').textContent).toContain('Finished · 1');
    expect(card('background').querySelector('button[aria-label^="Remove"]')).toBeNull();
    act(() => { card('background').querySelector<HTMLButtonElement>('button[aria-expanded]')!.click(); });
    expect(card('background').getAttribute('data-open')).toBe('false');
    act(() => root.unmount());
    root = createRoot(host);
    act(() => root.render(<ViewStack views={[]} overlordId="ovr-1" progress={[running]} sessionId="s1" />));
    expect(card('background').getAttribute('data-open')).toBe('false');
  });

  it('with only finished commands the card is folded; open, it lists them and clears them', () => {
    act(() => root.render(<ViewStack views={[]} overlordId="ovr-1" progress={[finished]} sessionId="s-clear" />));
    expect(card('background').getAttribute('data-open')).toBe('false');
    expect(card('background').textContent).toContain('1 finished');
    act(() => { card('background').querySelector<HTMLButtonElement>('button[aria-expanded]')!.click(); });
    expect(card('background').querySelector('[data-progress-card="t2"]')).not.toBeNull();
    const clear = [...card('background').querySelectorAll('button')].find(b => b.textContent === 'Clear all')!;
    act(() => { clear.click(); });
    expect(host.innerHTML).toBe('');
  });

  it('a step card expands read-only and × removes the group', async () => {
    const calls: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => { calls.push([url, init?.method, JSON.parse(String(init?.body))]); return new Response('{}'); }));
    act(() => root.render(<ViewStack views={[]} overlordId="ovr-1" pins={pins} />));
    act(() => { card('steps:g').querySelector<HTMLButtonElement>('button[aria-expanded]')!.click(); });
    expect([...card('steps:g').querySelectorAll('[data-step]')].map(r => r.getAttribute('data-state'))).toEqual(['done', 'skipped', 'next']);
    expect(card('steps:g').querySelector('input')).toBeNull();
    await act(async () => { card('steps:g').querySelector<HTMLButtonElement>('button[aria-label^="Remove these steps"]')!.click(); });
    expect(calls).toEqual([['/api/todos/group', 'PUT', { overlordId: 'ovr-1', group: 'g', items: [] }]]);
  });
});

describe('TodoList', () => {
  it('leaves step groups out when they are shown as views', () => {
    const all = pins as unknown as Pin[];
    act(() => root.render(<TodoList pins={all} overlordId="ovr-1" hideStepGroups />));
    expect(host.querySelector('[data-step-group]')).toBeNull();
    expect(host.querySelectorAll('[data-todo]')).toHaveLength(1);
    act(() => root.render(<TodoList pins={all} overlordId="ovr-1" />));
    expect(host.querySelector('[data-step-group="start"]')).not.toBeNull();
  });
});
