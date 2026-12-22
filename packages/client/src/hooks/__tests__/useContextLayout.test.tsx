// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONTEXT_LAYOUT_KEY, readContextLayout, useContextLayout } from '../useContextLayout';
import { ContextRail } from '../../components/ContextRail';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Panel({ id }: { id: string }) {
  const [layout, set] = useContextLayout();
  return <div data-panel={id} data-layout={layout}><ContextRail layout={layout} onChange={set} attention /></div>;
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { localStorage.clear(); host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const layouts = () => [...host.querySelectorAll('[data-panel]')].map(p => p.getAttribute('data-layout'));
const click = (label: string) => act(() => { host.querySelector<HTMLButtonElement>(`[aria-label^="${label}"]`)!.click(); });

describe('useContextLayout + ContextRail', () => {
  it('switches every panel at once and remembers the choice', () => {
    act(() => root.render(<><Panel id="a" /><Panel id="b" /></>));
    expect(layouts()).toEqual(['split', 'split']);
    click('Widen context');
    expect(layouts()).toEqual(['context', 'context']);
    expect(localStorage.getItem(CONTEXT_LAYOUT_KEY)).toBe('context');
    click('Back to split');
    click('Hide context');
    expect(layouts()).toEqual(['main', 'main']);
    expect(host.querySelector('[aria-label="Show context — a view waits on you"]')).not.toBeNull();
    click('Show context');
    expect(layouts()).toEqual(['split', 'split']);
    expect(localStorage.getItem(CONTEXT_LAYOUT_KEY)).toBeNull();
  });

  it('ignores a stored value it does not know', () => {
    localStorage.setItem(CONTEXT_LAYOUT_KEY, 'weird');
    expect(readContextLayout()).toBe('split');
  });
});
