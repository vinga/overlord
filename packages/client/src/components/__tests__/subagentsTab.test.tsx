// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, it, expect, vi } from 'vitest';
import { SubagentsTab } from '../detail/SubagentsTab';
import type { Session } from '../../types';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

describe('SubagentsTab', () => {
  it('lists working subagents, folds older finished ones, and opens one on click', () => {
    const old = new Date(Date.now() - 3 * 3600_000).toISOString();
    const session = {
      sessionId: 's1', color: '#888',
      subagents: [
        { agentId: 'a1', agentType: 'Explore', description: 'find code', state: 'working', lastActivity: new Date().toISOString() },
        { agentId: 'a2', agentType: 'Plan', description: 'old plan', state: 'closed', lastActivity: old },
      ],
    } as unknown as Session;
    const onSelect = vi.fn();
    const el = document.createElement('div'); document.body.append(el);
    const root = createRoot(el);
    act(() => root.render(<SubagentsTab session={session} onSelectSession={onSelect} />));
    expect(el.textContent).toContain('find code');
    expect(el.textContent).not.toContain('old plan');
    const fold = [...el.querySelectorAll('button')].find(b => /1 older/.test(b.textContent ?? ''))!;
    act(() => fold.click());
    expect(el.textContent).toContain('old plan');
    act(() => (el.querySelector('li') as HTMLElement).click());
    expect(onSelect).toHaveBeenCalledWith(session, 'a1');
    act(() => root.unmount());
  });
});
