// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StopWhileWorkingDialog } from '../StopWhileWorkingDialog';
import { requestStop } from '../../lib/stopRequest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn(async () => ({ ok: true }) as Response);
beforeEach(() => {
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  vi.stubGlobal('fetch', fetchMock); fetchMock.mockClear();
  act(() => root.render(<StopWhileWorkingDialog />));
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent === text)!;

describe('StopWhileWorkingDialog', () => {
  it('runs at once when the session is not working', () => {
    const now = vi.fn();
    requestStop({ state: 'waiting' }, { sessionId: 's1', action: 'close', now });
    expect(now).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('asks when working: now runs the action', () => {
    const now = vi.fn();
    act(() => requestStop({ state: 'working' }, { sessionId: 's1', name: 'Rozne', action: 'archive', now }));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Rozne is still working');
    act(() => button('Archive now').click());
    expect(now).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('asks when working: later stores a pending stop, cancel does nothing', () => {
    const now = vi.fn();
    act(() => requestStop({ state: 'thinking' }, { sessionId: 's1', action: 'close', now }));
    act(() => button('Close when it finishes').click());
    expect(now).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/s1/pending-stop', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ action: 'close' }) }));

    act(() => requestStop({ state: 'working' }, { sessionId: 's1', action: 'close', now }));
    act(() => button('Cancel').click());
    expect(now).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
