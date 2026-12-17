// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitSyncStatus, fetchedAgo } from '../GitSyncStatus';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const render = (props: React.ComponentProps<typeof GitSyncStatus>) => {
  act(() => root.render(<GitSyncStatus {...props} />));
  return host.textContent ?? '';
};

describe('GitSyncStatus', () => {
  it('says nothing before the server has read the branch', () => {
    expect(render({})).toBe('');
  });

  it('says all pushed when nothing is left to commit, push or pull', () => {
    expect(render({ gitUpstream: 'origin/main' })).toBe('✓ all pushed·never fetched');
  });

  it('says what is left to commit, and nothing more when in sync', () => {
    expect(render({ gitUpstream: 'origin/main', gitDirty: 11 })).toBe('11 to commit·never fetched');
  });

  it('lists commit, push and pull, commit first', () => {
    expect(render({ gitUpstream: 'origin/main', gitAhead: 2, gitBehind: 3, gitDirty: 4 }))
      .toBe('4 to commit·↑2 to push·↓3 to pull·never fetched');
  });

  it('flags a branch that tracks no remote', () => {
    expect(render({ gitUpstream: null, gitDirty: 1 })).toBe('1 to commit·not on remote');
  });

  it('words the age of the last fetch', () => {
    const now = 1_000_000_000_000;
    expect(fetchedAgo(now - 20_000, now)).toBe('just now');
    expect(fetchedAgo(now - 5 * 60_000, now)).toBe('5 min ago');
    expect(fetchedAgo(now - 3 * 3_600_000, now)).toBe('3 h ago');
    expect(fetchedAgo(now - 3 * 86_400_000, now)).toBe('3 d ago');
  });

  describe('fetching', () => {
    let calls: Array<{ url: string; body: { cwd: string; auto?: boolean } }>;
    let respond: () => Response;
    beforeEach(() => {
      calls = [];
      respond = () => new Response(JSON.stringify({ ok: true }), { status: 200 });
      vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, body: JSON.parse(String(init.body)) });
        return respond();
      }));
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    const button = () => host.querySelector<HTMLButtonElement>('[data-fetch-btn]');

    it('shows the age and no button without a folder', () => {
      expect(render({ gitUpstream: 'origin/main', gitBehind: 7, gitFetchedAt: Date.now() - 3 * 86_400_000 }))
        .toBe('↓7 to pull·fetched 3 d ago');
      expect(button()).toBeNull();
      expect(calls).toEqual([]);
    });

    it('fetches on click', async () => {
      render({ gitUpstream: 'origin/main', gitFetchedAt: Date.now() - 60_000, cwd: '/repo' });
      expect(calls).toEqual([]); // fresh: no background fetch
      await act(async () => { button()!.click(); });
      expect(calls).toEqual([{ url: '/api/git/fetch', body: { cwd: '/repo' } }]);
    });

    it('says when the fetch failed', async () => {
      respond = () => new Response(JSON.stringify({ error: 'could not resolve host' }), { status: 502 });
      render({ gitUpstream: 'origin/main', gitFetchedAt: Date.now() - 60_000, cwd: '/repo' });
      await act(async () => { button()!.click(); });
      const failed = host.querySelector('[data-fetch-error]');
      expect(failed?.textContent).toBe('fetch failed');
      expect(failed?.getAttribute('title')).toBe('could not resolve host');
    });

    it('fetches in the background once when the last fetch is over an hour old', async () => {
      const props = { gitUpstream: 'origin/main', gitFetchedAt: Date.now() - 2 * 3_600_000, cwd: '/repo' };
      await act(async () => { root.render(<GitSyncStatus {...props} />); });
      expect(calls).toEqual([{ url: '/api/git/fetch', body: { cwd: '/repo', auto: true } }]);
      // A re-render with the same stale state does not ask again.
      await act(async () => { root.render(<GitSyncStatus {...props} gitDirty={1} />); });
      expect(calls).toHaveLength(1);
    });

    it('does not fetch in the background for a branch with no remote', async () => {
      await act(async () => { root.render(<GitSyncStatus gitUpstream={null} gitDirty={1} cwd="/repo" />); });
      expect(calls).toEqual([]);
    });
  });
});
