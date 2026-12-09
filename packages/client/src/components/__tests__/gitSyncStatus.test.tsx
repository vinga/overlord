// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitSyncStatus } from '../GitSyncStatus';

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
    expect(render({ gitUpstream: 'origin/main' })).toBe('✓ all pushed');
  });

  it('says what is left to commit, and nothing more when in sync', () => {
    expect(render({ gitUpstream: 'origin/main', gitDirty: 11 })).toBe('11 to commit');
  });

  it('lists commit, push and pull, commit first', () => {
    expect(render({ gitUpstream: 'origin/main', gitAhead: 2, gitBehind: 3, gitDirty: 4 }))
      .toBe('4 to commit·↑2 to push·↓3 to pull');
  });

  it('flags a branch that tracks no remote', () => {
    expect(render({ gitUpstream: null, gitDirty: 1 })).toBe('1 to commit·not on remote');
  });
});
