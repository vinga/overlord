// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let reportDirty: ((d: boolean) => void) | undefined;
vi.mock('../RoomFilesPanel', () => ({
  RoomFilesPanel: (p: { cwd: string; hasPr: boolean; onDirtyChange?: (d: boolean) => void }) => {
    reportDirty = p.onDirtyChange;
    return <div data-files={p.cwd} data-pr={p.hasPr} />;
  },
}));
import { SessionFiles } from '../SessionFiles';

const wt = { path: '/wt', name: 'wt', branch: 'feat/x' };
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const render = (worktrees?: typeof wt[]) => act(async () => root.render(<SessionFiles roomCwd="/repo" roomBranch="main" hasPr worktrees={worktrees} />));
const shown = () => host.querySelector('[data-files]')!.getAttribute('data-files');
const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!;

it('shows the plain room tree without a worktree', async () => {
  await render();
  expect(shown()).toBe('/repo');
  expect(host.querySelector('button')).toBeNull();
});

it('opens on the worktree, says so, and switches to the main folder', async () => {
  await render([wt]);
  expect(shown()).toBe('/wt');
  expect(host.querySelector('[data-files]')!.getAttribute('data-pr')).toBe('false');
  expect(host.querySelector('[data-worktree]')!.textContent).toContain('wtfeat/x');
  await act(async () => button('Main folder').click());
  expect(shown()).toBe('/repo');
});

it('keeps unsaved edits when the switch is not confirmed', async () => {
  vi.stubGlobal('confirm', vi.fn(() => false));
  await render([wt]);
  reportDirty!(true);
  await act(async () => button('Main folder').click());
  expect(shown()).toBe('/wt');
});

it('stays on the open folder when a worktree appears, and falls back when it is removed', async () => {
  await render();
  await render([wt]);
  expect(shown()).toBe('/repo');
  await act(async () => button('Worktree').click());
  expect(shown()).toBe('/wt');
  await render();
  expect(shown()).toBe('/repo');
});
