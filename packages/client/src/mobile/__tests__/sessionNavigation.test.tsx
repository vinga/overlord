// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SessionNavigation } from '../SessionNavigation';
import { swipeDestination, swipeDirection } from '../useSessionSwipe';
import type { MobileSessionRow } from '../groupSessions';

it('loops through the list and starred views in both directions', () => {
  expect(swipeDestination(['a', 'b'], null, 1)).toBe('a');
  expect(swipeDestination(['a', 'b'], 'a', -1)).toBeNull();
  expect(swipeDestination(['a', 'b'], 'a', 1)).toBe('b');
  expect(swipeDestination(['a', 'b'], 'b', 1)).toBeNull();
  expect(swipeDestination(['a', 'b'], null, -1)).toBe('b');
  expect(swipeDestination([], null, 1)).toBeUndefined();
  expect(swipeDestination(['a'], 'other', -1)).toBeNull();
  expect(swipeDestination(['a'], 'other', 1)).toBe('a');
  expect(swipeDirection(-90, 10)).toBe(1);
  expect(swipeDirection(90, 10)).toBe(-1);
  expect(swipeDirection(90, 100)).toBeNull();
  expect(swipeDirection(20, 0)).toBeNull();
});
it('offers thumb controls without repeating the session title or swipe instructions', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const row = (id: string) => ({ id, name: id, roomName: 'Project', status: 'idle', session: {} } as MobileSessionRow);
  const navigate = vi.fn(), select = vi.fn(), back = vi.fn(), more = vi.fn();
  try {
    act(() => root.render(<SessionNavigation row={row('b')} starred={[row('a'), row('b'), row('c')]}
      onNavigate={navigate} onSelect={select} onBack={back} onMore={more} menuOpen={false} />));
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Previous view"]')!.click());
    expect(navigate).toHaveBeenCalledWith(-1);
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Next view"]')!.click());
    expect(navigate).toHaveBeenLastCalledWith(1);
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Back to sessions"]')!.click());
    expect(back).toHaveBeenCalledOnce();
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Session actions"]')!.click());
    expect(more).toHaveBeenCalledOnce();
    expect(host.textContent).not.toContain('swipe');
    expect(host.textContent).not.toContain('Project');
    const dots = host.querySelectorAll<HTMLButtonElement>('[aria-label="Starred session statuses"] button');
    expect(dots).toHaveLength(3);
    expect(dots[1].getAttribute('aria-current')).toBe('page');
    expect(dots[1].getAttribute('aria-label')).toContain('b: Idle');
    expect(host.textContent).not.toContain('2/3');
    expect(host.querySelector('[aria-label="Back to sessions"]')?.textContent).toBe('');
    act(() => dots[0].click());
    expect(select).toHaveBeenCalledWith('a');
    act(() => dots[2].click());
    expect(select).toHaveBeenLastCalledWith('c');
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
