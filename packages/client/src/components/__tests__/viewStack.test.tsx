// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionView } from '../../types';
import { ViewStack } from '../views/ViewStack';
import { optionLayout, orderViews, viewSummary } from '../views/viewModel';
import { splitViewBlocks, withViewStubs, clickedViewGo } from '../../lib/viewMarker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const decisions: SessionView = {
  surfaceId: 'decisions', component: 'Decisions', title: 'Decisions', attention: true, updatedAt: Date.now() - 5 * 60_000, source: 'push',
  data: { items: [
    { id: '1', question: 'Keep it?', context: 'It replaces the array.', options: [{ key: 'a', label: 'keep' }, { key: 'b', label: 'reject' }], pick: 'a' },
    { id: '2', question: 'Fix now?', options: [{ key: 'a', label: 'follow-up' }, { key: 'b', label: 'fix now' }] },
  ] },
};
const stages: SessionView = {
  surfaceId: 'delivery', component: 'Stages', title: 'Delivery', updatedAt: Date.now(), source: 'push',
  data: { items: [{ name: 'start', state: 'done' }, { name: 'pr', state: 'skipped' }, { name: 'resolve', state: 'paused' }, { name: 'qa', state: 'open' }] },
};
const notes: SessionView = {
  surfaceId: 'notes', component: 'Markdown', title: 'Notes', updatedAt: Date.now(), source: 'message',
  data: { markdown: '## Status **now**\n\n[go on](ask:continue)' },
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { localStorage.clear(); host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const render = (views: SessionView[] | undefined, onSend?: (t: string) => boolean) =>
  act(() => root.render(<ViewStack views={views} overlordId="ovr-1" onSend={onSend} />));
const card = (id: string) => host.querySelector<HTMLElement>(`[data-view-card="${id}"]`)!;
const open = (id: string) => act(() => { card(id).querySelector<HTMLButtonElement>('button')!.click(); });

describe('view model', () => {
  it('summarises each component in one line', () => {
    expect(viewSummary(decisions)).toBe('2 waiting');
    expect(viewSummary({ ...decisions, answered: { 1: 'a' } })).toBe('1 waiting');
    expect(viewSummary({ ...decisions, answered: { 1: 'a', 2: 'b' } })).toBe('2 answered');
    expect(viewSummary(stages)).toBe('resolve ⏸️ · 2 of 4');
    expect(viewSummary(notes)).toBe('Status now');
    expect(viewSummary({ ...notes, data: { markdown: '| a | b |\n|---|---|' } })).toBe('');
    expect(viewSummary({ ...notes, data: { markdown: 'See [the PR](https://x.y/1) first' } })).toBe('See the PR first');
  });
  it('puts views that wait on the user first', () => {
    expect(orderViews([stages, notes, decisions]).map(v => v.surfaceId)).toEqual(['decisions', 'delivery', 'notes']);
  });
});

describe('ViewStack', () => {
  it('renders nothing without views', () => {
    render(undefined);
    expect(host.innerHTML).toBe('');
    render([]);
    expect(host.innerHTML).toBe('');
  });

  it('shows collapsed cards, attention first, and remembers what was opened', () => {
    render([stages, decisions]);
    expect([...host.querySelectorAll('[data-view-card]')].map(c => c.getAttribute('data-view-card'))).toEqual(['decisions', 'delivery']);
    expect(card('decisions').textContent).toContain('2 waiting');
    expect(host.querySelector('[data-option]')).toBeNull();
    open('delivery');
    expect([...host.querySelectorAll('[data-stage]')].map(s => `${s.getAttribute('data-stage')}:${s.getAttribute('data-state')}`))
      .toEqual(['start:done', 'pr:skipped', 'resolve:paused', 'qa:open']);
    act(() => root.unmount());
    root = createRoot(host);
    render([stages, decisions]);
    expect(card('delivery').getAttribute('data-open')).toBe('true');
    expect(card('decisions').getAttribute('data-open')).toBe('false');
  });

  it('a decision click asks the server for the prompt, sends it once and locks the item', async () => {
    const calls: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ok: true, action: { userMessage: 'Decision 2 ("Fix now?"): b — fix now' } }), { status: 200 });
    }));
    const sent: string[] = [];
    render([decisions], (t) => { sent.push(t); return true; });
    open('decisions');
    const option = card('decisions').querySelector<HTMLButtonElement>('[data-decision="2"] [data-option="b"]')!;
    await act(async () => { option.click(); });
    expect(calls).toEqual([{ overlordId: 'ovr-1', surfaceId: 'decisions', name: 'answer', context: { decision: '2', options: ['b'] } }]);
    expect(sent).toEqual(['Decision 2 ("Fix now?"): b — fix now']);
    expect(option.querySelector('[aria-label="sent"]')).not.toBeNull();
    expect([...card('decisions').querySelectorAll<HTMLButtonElement>('[data-decision="2"] [data-option]')].every(b => b.disabled)).toBe(true);
    expect(card('decisions').querySelector<HTMLButtonElement>('[data-decision="1"] [data-option="a"]')!.disabled).toBe(false);
  });

  it('says so and unlocks when the prompt could not be sent', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
    const sent: string[] = [];
    render([decisions], (t) => { sent.push(t); return true; });
    open('decisions');
    const option = card('decisions').querySelector<HTMLButtonElement>('[data-decision="1"] [data-option="a"]')!;
    await act(async () => { option.click(); });
    expect(sent).toEqual([]);
    expect(card('decisions').querySelector('[data-failed]')).not.toBeNull();
    expect(option.disabled).toBe(false);
  });

  it('shows the server-recorded answer and offers no actions without a way to send', () => {
    render([{ ...decisions, answered: { 1: 'b' } }]);
    open('decisions');
    expect(card('decisions').querySelector('[data-decision="1"] [data-option="b"] [aria-label="sent"]')).not.toBeNull();
    expect(card('decisions').querySelector('[data-explain]')).toBeNull();
  });

  it('a markdown view sends its ask: chips', () => {
    const sent: string[] = [];
    render([notes], (t) => { sent.push(t); return true; });
    open('notes');
    act(() => { card('notes').querySelector<HTMLElement>('.askLink')!.click(); });
    expect(sent).toEqual(['continue']);
  });

  it('× removes the view', async () => {
    const calls: Array<[string, string | undefined]> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => { calls.push([url, init?.method]); return new Response('{}'); }));
    render([stages]);
    await act(async () => { card('delivery').querySelector<HTMLButtonElement>('button[aria-label^="Remove"]')!.click(); });
    expect(calls).toEqual([['/api/views/delivery?overlordId=ovr-1', 'DELETE']]);
  });
});

describe('view marker stubs', () => {
  const text = 'Before.\n\n<!--ovr:view decisions title="You & me" attention-->\n| a |\n|---|\n| [x](ask:1%20a) |\n<!--/ovr:view-->\n\nAfter.';

  it('splits text and blocks', () => {
    expect(splitViewBlocks(text)).toEqual([
      { kind: 'text', text: 'Before.\n' },
      { kind: 'view', surfaceId: 'decisions', title: 'You & me', text: '| a |\n|---|\n| [x](ask:1%20a) |' },
      { kind: 'text', text: '\nAfter.' },
    ]);
    expect(splitViewBlocks('plain')).toEqual([{ kind: 'text', text: 'plain' }]);
  });

  it('leaves fenced and unclosed markers as text', () => {
    expect(splitViewBlocks('```\n<!--ovr:view a-->\nx\n<!--/ovr:view-->\n```').every(s => s.kind === 'text')).toBe(true);
    expect(splitViewBlocks('<!--ovr:view a-->\nnever closed')).toEqual([{ kind: 'text', text: 'never closed' }]);
  });

  it('folds a block into a stub that still holds the original', () => {
    const html = withViewStubs(text, md => `<p>${md.trim()}</p>`);
    host.innerHTML = html;
    const stub = host.querySelector('details.viewStub')!;
    expect(stub.getAttribute('data-view-stub')).toBe('decisions');
    expect(stub.hasAttribute('open')).toBe(false);
    expect(stub.querySelector('.viewStubTitle')!.textContent).toBe('You & me');
    expect(stub.querySelector('.viewStubBody')!.textContent).toContain('ask:1%20a');
    expect(host.textContent).toContain('Before.');
    expect(host.textContent).toContain('After.');
    expect(clickedViewGo(stub.querySelector('[data-view-go]'))).toBe('decisions');
    expect(clickedViewGo(stub.querySelector('.viewStubTitle'))).toBeNull();
  });

  it('passes text without markers straight to the renderer', () => {
    const render = vi.fn((md: string) => md.toUpperCase());
    expect(withViewStubs('hello', render)).toBe('HELLO');
    expect(render).toHaveBeenCalledTimes(1);
  });
});

describe('decisions: layout, multiple choice, actions, refresh', () => {
  const view: SessionView = {
    surfaceId: 'for-you', component: 'Decisions', title: 'For you', attention: true, updatedAt: Date.now(), source: 'push', refreshPrompt: '/status',
    data: { items: [
      { id: 'q-short', question: 'Keep?', options: [{ key: 'y', label: 'yes' }, { key: 'n', label: 'no' }], pick: 'y', pickWhy: 'it is cheap' },
      { id: 'q-long', question: 'Where?', found: 'Two callers.', options: [{ key: 'a', label: 'in this PR', result: 'adds 2 files' }, { key: 'b', label: 'later' }] },
      { id: 'q-multi', question: 'Which?', multiple: true, pick: 'a,c', options: [{ key: 'a', label: 'retry' }, { key: 'b', label: 'cache' }, { key: 'c', label: 'timeout' }] },
      { id: 'approve', question: 'Ask a reviewer to approve PR 848', options: [], where: 'in GitHub' },
    ] },
  };
  const item = (id: string) => card('for-you').querySelector<HTMLElement>(`[data-decision="${id}"]`)!;

  it('shows the recommendation with its reason, and a labelled explain button', () => {
    render([view], () => true);
    open('for-you');
    expect(item('q-short').querySelector('[data-pick-why]')!.textContent).toBe('★ Pick y — it is cheap');
    expect(item('q-multi').querySelector('[data-pick-why]')!.textContent).toBe('★ Pick a, c');
    expect([...item('q-multi').querySelectorAll('[aria-label="recommended"]')]).toHaveLength(2);
    expect(item('q-long').querySelector('[data-pick-why]')).toBeNull();
    expect(item('q-long').querySelector('[data-explain]')!.textContent).toBe('💡 explain');
  });

  it('short answers go on one line, long or explained ones stack', () => {
    const d = (labels: string[], result?: string) => ({ id: 'x', question: 'q', options: labels.map((label, i) => ({ key: String(i), label, ...(result ? { result } : {}) })) });
    expect(optionLayout(d(['yes', 'no']))).toBe('inline');
    expect(optionLayout(d(['x'.repeat(18)]))).toBe('inline');
    expect(optionLayout(d(['yes', 'x'.repeat(19)]))).toBe('stacked');
    expect(optionLayout(d(['yes'], 'leads to this'))).toBe('stacked');
    render([view], () => true);
    open('for-you');
    expect(item('q-short').querySelector('[data-layout]')!.getAttribute('data-layout')).toBe('inline');
    expect(item('q-long').querySelector('[data-layout]')!.getAttribute('data-layout')).toBe('stacked');
    expect(item('q-long').textContent).toContain('adds 2 files');
    expect(item('q-long').textContent).toContain('Two callers.');
    expect(item('q-short').querySelector('[data-option="y"] [aria-label="recommended"]')).not.toBeNull();
  });

  it('multiple choice: ticks select, Send sends them together once', async () => {
    const calls: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ok: true, action: { userMessage: 'Decision q-multi ("Which?"): a, c — retry; timeout' } }));
    }));
    const sent: string[] = [];
    render([view], (t) => { sent.push(t); return true; });
    open('for-you');
    const opt = (k: string) => item('q-multi').querySelector<HTMLButtonElement>(`[data-option="${k}"]`)!;
    const send = () => item('q-multi').querySelector<HTMLButtonElement>('[data-send]');
    expect(send()!.disabled).toBe(true);
    act(() => { opt('a').click(); });
    act(() => { opt('b').click(); });
    act(() => { opt('c').click(); });
    act(() => { opt('b').click(); }); // untick
    expect(calls).toEqual([]);
    expect([opt('a'), opt('b'), opt('c')].map(o => o.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'true']);
    expect(send()!.textContent).toBe('Send 2');
    await act(async () => { send()!.click(); });
    expect(calls).toEqual([{ overlordId: 'ovr-1', surfaceId: 'for-you', name: 'answer', context: { decision: 'q-multi', options: ['a', 'c'] } }]);
    expect(sent).toEqual(['Decision q-multi ("Which?"): a, c — retry; timeout']);
    expect(send()).toBeNull();
    expect([opt('a'), opt('b'), opt('c')].every(o => o.disabled)).toBe(true);
    expect([opt('a'), opt('b'), opt('c')].map(o => !!o.querySelector('[aria-label="sent"]'))).toEqual([true, false, true]);
  });

  it('shows a recorded multiple answer after a reload', () => {
    render([{ ...view, answered: { 'q-multi': 'a,c' } }], () => true);
    open('for-you');
    expect(['a', 'b', 'c'].map(k => !!item('q-multi').querySelector(`[data-option="${k}"] [aria-label="sent"]`))).toEqual([true, false, true]);
    expect(viewSummary({ ...view, answered: { 'q-multi': 'a,c' } })).toBe('3 waiting');
  });

  it('an action has no buttons and no explain, only where to do it', () => {
    render([view], () => true);
    open('for-you');
    expect(item('approve').querySelector('button')).toBeNull();
    expect(item('approve').querySelector('[data-action]')!.textContent).toBe('→ in GitHub');
  });

  it('↻ asks the server for the stored prompt and sends it; no ↻ without a prompt', async () => {
    const calls: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ok: true, action: { userMessage: '/status' } }));
    }));
    const sent: string[] = [];
    render([view, { ...decisions, surfaceId: 'plain' }], (t) => { sent.push(t); return true; });
    expect(card('plain').querySelector('[data-refresh]')).toBeNull();
    await act(async () => { card('for-you').querySelector<HTMLButtonElement>('[data-refresh]')!.click(); });
    expect(calls).toEqual([{ overlordId: 'ovr-1', surfaceId: 'for-you', name: 'refresh', context: {} }]);
    expect(sent).toEqual(['/status']);
  });

  it('stages show their link and note', () => {
    render([{ ...stages, data: { ...stages.data, note: 'Agent: watching PR 848', link: { label: 'BACKEND-1 — Title', url: 'https://example.test/1' } } }]);
    open('delivery');
    expect(card('delivery').querySelector('a')!.getAttribute('href')).toBe('https://example.test/1');
    expect(card('delivery').querySelector('[data-stages-note]')!.textContent).toBe('Agent: watching PR 848');
  });
});

describe('Diff view', () => {
  const diffView: SessionView = {
    surfaceId: 'changes', component: 'Diff', title: 'Changes', updatedAt: Date.now(), source: 'push',
    data: { diff: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n keep\n-old line\n+new line\ndiff --git a/b.md b/b.md\n--- /dev/null\n+++ b/b.md\n@@ -0,0 +1 @@\n+hi\n' },
  };

  it('summarises files and counts, renders per-file rows, and expands full width', () => {
    expect(viewSummary(diffView)).toBe('2 files · +2 −1');
    render([diffView]);
    open('changes');
    const body = card('changes');
    expect([...body.querySelectorAll('section section > button[aria-expanded]')].map(b => b.textContent)).toEqual([
      expect.stringContaining('a.ts'), expect.stringContaining('b.md'),
    ]);
    expect(body.textContent).toContain('new line');
    expect(body.textContent).toContain('added');
    act(() => { [...body.querySelectorAll('button')].find(b => b.textContent === 'Expand')!.click(); });
    expect(document.querySelector('[role="dialog"][aria-label="Diff: Changes"]')).not.toBeNull();
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(document.querySelector('[role="dialog"][aria-label="Diff: Changes"]')).toBeNull();
  });
});
