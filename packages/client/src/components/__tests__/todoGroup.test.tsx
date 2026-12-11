// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TodoList } from '../TodoList';
import { groupSteps, groupSummary } from '../TodoGroup';
import type { Pin } from '../../types';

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

const step = (id: string, title: string, extra: Partial<Pin> = {}): Pin => ({
  id: `grp-hy-deliver-${id}`, url: '', title: `${id} ${title}`, kind: 'todo', text: `${id} ${title}`,
  owner: 'agent', group: 'hy-deliver', groupTitle: 'start', createdAt: 1, ...extra,
});
const manual: Pin = { id: 'm', url: '', title: 'Mine', kind: 'todo', text: 'Mine', createdAt: 1 };
const steps = [
  step('1', 'Read the ticket', { done: true }),
  step('2b', 'Claim the ticket', { skipped: true, note: 'already mine' }),
  step('3', 'Plan gate'),
  step('4', 'Handoff'),
];
const toggle = () => container.querySelector<HTMLButtonElement>('[data-step-group] button[aria-expanded]')!;

describe('step groups in the TODO list', () => {
  it('groupSummary counts done and skipped as closed; next is the first open step', () => {
    const [g] = groupSteps([manual, ...steps]);
    expect(g).toMatchObject({ key: 'hy-deliver', title: 'start' });
    expect(groupSummary(g.steps)).toMatchObject({ closed: 2, total: 4, next: steps[2] });
    expect(groupSummary([steps[0], steps[1]]).next).toBeUndefined();
  });

  it('is one collapsed line: label, count, next step; steps count under All and Agent', () => {
    act(() => root.render(<TodoList pins={[manual, ...steps]} overlordId="ovr-1" />));
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(toggle().textContent).toBe('▸start2 of 4▶️ next: 3 Plan gate');
    expect(container.querySelectorAll('[data-step]')).toHaveLength(0);
    expect(container.querySelector('h3')!.textContent).toBe('TODO2/5');
    expect([...container.querySelectorAll('[role=tab]')].map(t => t.textContent)).toEqual(['All5', 'User1', 'Agent4']);
    expect([...container.querySelectorAll('[data-todo]')].map(e => e.getAttribute('data-todo'))).toEqual(['m']);
  });

  it('expands to every step with its state and the skip note, with no checkbox', () => {
    act(() => root.render(<TodoList pins={[manual, ...steps]} overlordId="ovr-1" />));
    act(() => toggle().click());
    const rows = [...container.querySelectorAll('[data-step]')];
    expect(rows.map(r => r.getAttribute('data-state'))).toEqual(['done', 'skipped', 'next', 'open']);
    expect(rows.map(r => r.querySelector('[role=img]')!.textContent)).toEqual(['✅', '⏭️', '▶️', '⬜']);
    expect(rows[1].textContent).toContain('already mine');
    expect(container.querySelector('[data-step-group] input')).toBeNull();
    // The next step is in the list now, not repeated in the header.
    expect(toggle().textContent).toBe('▾start2 of 4');
  });

  it('shows a tick and no next step once every step is closed; tabs stay with steps alone', () => {
    act(() => root.render(<TodoList pins={[steps[0], steps[1]]} overlordId="ovr-1" />));
    expect(toggle().textContent).toBe('▸start2 of 2 ✓');
    expect([...container.querySelectorAll('[role=tab]')].map(t => t.textContent)).toEqual(['All2', 'User0', 'Agent2']);
  });

  it('hides under the User tab; × removes the whole group with an empty replace', () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{}')));
    vi.stubGlobal('fetch', fetchMock);
    act(() => root.render(<TodoList pins={[manual, ...steps]} overlordId="ovr-1" />));
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Remove steps start"]')!.click());
    expect(fetchMock).toHaveBeenCalledWith('/api/todos/group', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ overlordId: 'ovr-1', group: 'hy-deliver', items: [] }),
    }));
    act(() => container.querySelector<HTMLButtonElement>('[data-tab="user"]')!.click());
    expect(container.querySelector('[data-step-group]')).toBeNull();
  });
});
