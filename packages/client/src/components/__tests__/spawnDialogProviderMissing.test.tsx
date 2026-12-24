// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpawnDialog } from '../SpawnDialog';
import { PROVIDER_INSTALL_REQUEST_EVENT, setProviderAvailability } from '../../lib/providerAvailability';

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ current: '/project', dirs: [], parent: null }) })));
  setProviderAvailability({
    npmAvailable: true,
    providers: {
      claude: { installed: true, label: 'Claude Code', path: '/bin/claude' },
      codex: { installed: false, label: 'Codex', installCmd: 'npm i -g @openai/codex' },
      opencode: { installed: true, label: 'OpenCode', path: '/bin/opencode' },
      antigravity: { installed: false, label: 'Antigravity', installHint: 'Install agy.' },
    },
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const button = (text: string) => [...document.body.querySelectorAll('button')].find(b => b.textContent?.startsWith(text));

describe('provider CLI not installed', () => {
  it('marks Codex, blocks Spawn and offers Install & spawn', async () => {
    const onSpawn = vi.fn();
    const onClose = vi.fn();
    const requests: unknown[] = [];
    const onRequest = (e: Event) => requests.push((e as CustomEvent).detail);
    window.addEventListener(PROVIDER_INSTALL_REQUEST_EVENT, onRequest);
    await act(async () => root.render(<SpawnDialog open kind="session" defaultPath="/project"
      suggestedName="worker" onClose={onClose} onSpawn={onSpawn} />));

    expect(button('Codex')?.title).toBe('Codex CLI is not installed');
    expect(button('OpenCode')?.title).toBe('');

    act(() => button('Codex')!.click());
    expect(document.body.textContent).toContain('Codex CLI is not installed');
    expect(document.body.textContent).toContain('npm i -g @openai/codex');
    expect(button('Spawn')?.disabled).toBe(true);

    act(() => button('Install & spawn')!.click());
    expect(onSpawn).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
    expect(requests).toEqual([{ cwd: '/project', name: 'worker', mode: 'embedded', provider: 'codex' }]);
    window.removeEventListener(PROVIDER_INSTALL_REQUEST_EVENT, onRequest);
  });

  it('shows the manual hint, without Install, when there is no one-click command', async () => {
    await act(async () => root.render(<SpawnDialog open kind="session" defaultPath="/project"
      suggestedName="worker" onClose={vi.fn()} onSpawn={vi.fn()} />));
    act(() => button('Antigravity')!.click());
    expect(document.body.textContent).toContain('Install agy.');
    expect(button('Install & spawn')).toBeUndefined();
    expect(button('Spawn')?.disabled).toBe(true);
  });
});
