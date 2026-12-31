// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeskMenu } from '../DeskMenu';
import { SESSION_CONTINUED_EVENT } from '../../lib/sessionContinuation';
import type { Session } from '../../types';
import { takeMergeDraft } from '../../lib/mergeDraft';

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div'); document.body.append(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
const click = async (label: string) => {
  const button = Array.from(document.querySelectorAll('button')).find(b => b.textContent === label || b.title === label);
  expect(button, label).toBeTruthy();
  await act(async () => button!.click());
};
const renderMenu = async (sessionType: Session['sessionType'] = 'embedded') => {
  await act(async () => root.render(<DeskMenu onDelete={() => {}} name="Source" sessionRef="ovr-source"
    session={{ sessionId: 'source', sessionType, cwd: '/workspace', color: 'hsl(30, 75%, 55%)' } as Session} />));
  await click('Options');
};

describe('Continue with session menu', () => {
  it.each([
    ['Claude · Subscription', { provider: 'claude', claudeAuthMode: 'subscription' }],
    ['Claude · API', { provider: 'claude', claudeAuthMode: 'api' }],
    ['Codex', { provider: 'codex' }],
    ['Antigravity', { provider: 'antigravity' }],
  ])('starts only the explicitly selected %s and selects the new session', async (label, body) => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ sessionId: 'new-session' }) });
    vi.stubGlobal('fetch', fetchMock);
    const selected = vi.fn();
    window.addEventListener(SESSION_CONTINUED_EVENT, selected, { once: true });
    await renderMenu();
    await click('Continue with…');
    expect(fetchMock).not.toHaveBeenCalled();
    await click(label as string);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/sessions/source/continue', expect.objectContaining({
      method: 'POST', body: JSON.stringify(body),
    }));
    expect(selected.mock.calls[0][0].detail).toEqual({ sessionId: 'new-session' });
  });

  it('shows an API configuration error without falling back', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, json: async () => ({ error: 'Configure API key' }) });
    vi.stubGlobal('fetch', fetchMock);
    await renderMenu(); await click('Continue with…'); await click('Claude · API');
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('Configure API key');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not offer agent continuation for notes', async () => {
    await renderMenu('note');
    expect(document.body.textContent).not.toContain('Continue with…');
  });

  it('takes over from a session picked by room, sending at once', async () => {
    const row = (id: string, name: string, room: string, state = 'waiting') =>
      ({ sessionId: id, overlordId: `ovr-${id}`, name, provider: 'codex', cwd: `/${room}`, room, roomId: `/${room}`, state });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ currentRoomId: '/here', sessions: [
        row('a', 'Old work', 'there', 'closed'), row('b', 'Fresh work', 'there'), row('c', 'Neighbour', 'here'),
      ] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, sessionId: 'ovr-source' }) });
    vi.stubGlobal('fetch', fetchMock);
    const selected = vi.fn();
    window.addEventListener(SESSION_CONTINUED_EVENT, selected, { once: true });
    const texts = () => Array.from(document.querySelectorAll('[role="menuitem"]')).map(b => b.textContent);
    await renderMenu(); await click('Take over from…');
    expect(texts()).toEqual(['Take over from…', 'herethis room · 1', 'there2']);
    await click('there2');
    expect(texts()).toEqual(['there', 'Fresh workCodex · waiting', 'Old workCodex · closed']);
    await click('Old workCodex · closed');
    expect(fetchMock).toHaveBeenLastCalledWith('/api/sessions/source/take-over', expect.objectContaining({ body: JSON.stringify({ sourceSessionId: 'a' }) }));
    expect(selected.mock.calls[0][0].detail.sessionId).toBe('ovr-source');
    expect(takeMergeDraft('ovr-source', 'My draft')).toBe('My draft');
  });

  it('lets the user choose an existing session and prepares a merge draft', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ sessions: [
        { sessionId: 'original', overlordId: 'ovr-original', name: 'Original Claude', provider: 'claude', cwd: '/project', room: 'Project', state: 'closed' },
      ] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ sessionId: 'ovr-original', prompt: 'Merge this context' }) });
    vi.stubGlobal('fetch', fetchMock);
    const selected = vi.fn();
    window.addEventListener(SESSION_CONTINUED_EVENT, selected, { once: true });
    await renderMenu(); await click('Merge conversation…');
    const target = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Original Claude'))!;
    expect(target).toBeTruthy();
    expect(document.body.textContent).toContain('review and send');
    await act(async () => target.click());
    expect(fetchMock).toHaveBeenLastCalledWith('/api/sessions/source/merge', expect.objectContaining({ body: JSON.stringify({ targetSessionId: 'original' }) }));
    expect(selected.mock.calls[0][0].detail.sessionId).toBe('ovr-original');
    expect(takeMergeDraft('ovr-original', 'Existing draft')).toBe('Existing draft\n\nMerge this context');
  });
});
