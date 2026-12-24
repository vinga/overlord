// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpawnDialog } from '../SpawnDialog';
import { getAutoTitle, setAutoTitle } from '../quickSpawn';

let container: HTMLDivElement;
let root: Root;
let ok = true;
const patches = () => vi.mocked(fetch).mock.calls.filter(c => c[0] === '/api/settings').map(c => JSON.parse(c[1]!.body as string));
beforeEach(() => {
  ok = true;
  setAutoTitle(false, 6);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok, json: async () => ({ current: '/project', dirs: [], parent: null }) })));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = (kind: 'session' | 'note' = 'session') => act(async () => root.render(
  <SpawnDialog open kind={kind} defaultPath="/project" suggestedName="Juniper" onClose={vi.fn()} onSpawn={vi.fn()} />));
const box = () => document.body.querySelector<HTMLInputElement>('input[type=checkbox]');
const words = () => document.body.querySelector<HTMLInputElement>('input[type=number]')!;
const name = () => document.body.querySelector<HTMLInputElement>('input[placeholder="Session name..."]')!;
const type = (el: HTMLInputElement, v: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});

describe('title from the first words', () => {
  it('saves the checkbox and the count, and disables the name', async () => {
    await render();
    expect(box()!.checked).toBe(false);
    expect(name().disabled).toBe(false);
    await act(async () => box()!.click());
    expect(box()!.checked).toBe(true);
    expect(name().disabled).toBe(true);
    await type(words(), '');
    await type(words(), '25');
    await type(words(), '9');
    expect(patches()).toEqual([{ autoTitle: true, autoTitleWords: 6 }, { autoTitle: true, autoTitleWords: 9 }]);
    expect(getAutoTitle()).toEqual({ enabled: true, words: 9 });
  });

  it('opens with the saved choice', async () => {
    setAutoTitle(true, 4);
    await render();
    expect(box()!.checked).toBe(true);
    expect(words().value).toBe('4');
  });

  it('reverts when saving fails', async () => {
    await render();
    ok = false;
    await act(async () => box()!.click());
    expect(box()!.checked).toBe(false);
  });

  it('is off in Bridge mode and absent for notes', async () => {
    setAutoTitle(true, 6);
    await render();
    const bridge = [...document.body.querySelectorAll('span')].find(s => s.textContent === 'Bridge')!;
    await act(async () => bridge.click());
    expect(box()!.disabled).toBe(true);
    expect(name().disabled).toBe(false);
    await render('note');
    expect(box()).toBeNull();
  });
});
