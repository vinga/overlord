// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PinAdder, PinBar } from '../PinBar';
import { JiraChips } from '../JiraChips';
import { PrChips } from '../PrChips';
import { TodoList } from '../TodoList';
import { PinLevel } from '../PinLevel';
import type { Pin, Session } from '../../types';

vi.mock('../../hooks/useJiraMeta', () => ({ useJiraMeta: () => ({}) }));
vi.mock('../../hooks/usePrMeta', () => ({ usePrMeta: () => ({}) }));

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
  vi.stubGlobal('fetch', fetchMock);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const mk = (id: string, over: Partial<Pin> = {}): Pin => ({ id, url: `https://example.com/${id}`, title: id, kind: 'link', createdAt: 1, ...over });
const text = mk('note', { url: '', kind: 'text', text: 'remember this' });
const todo = mk('todo', { url: '', kind: 'todo', text: 'ship it' });
const ticket = mk('tick', { url: 'https://j.dev/browse/AB-1', kind: 'ticket' });
const file = mk('file', { url: 'file:///a/b.md', kind: 'file' });
const branch = mk('br', { url: 'https://github.com/o/r/tree/x', kind: 'branch' });
const tags = () => [...container.querySelectorAll<HTMLElement>('[data-pin-level]')];
const sent = (i = 0) => ({ url: fetchMock.mock.calls[i][0], body: JSON.parse((fetchMock.mock.calls[i][1] as RequestInit).body as string) });

describe('pin level tag', () => {
  it('every kind of chip names its level in words', () => {
    const pins = [mk('l'), text, ticket, file, branch];
    act(() => root.render(<><PinBar pins={pins} overlordId="ovr-1" multiline hideAdder /><PinBar pins={pins} cwd="/repo" moveTo="ovr-1" multiline hideAdder /></>));
    expect(tags().map(t => t.textContent)).toEqual([...Array(5).fill('Session'), ...Array(5).fill('Room')]);
  });

  it('moves up from the session and down from the room', async () => {
    act(() => root.render(<><PinBar pins={[mk('a')]} overlordId="ovr-1" hideAdder /><PinBar pins={[mk('b')]} cwd="/repo" moveTo="ovr-1" hideAdder /></>));
    await act(async () => { tags()[0].click(); });
    await act(async () => { tags()[1].click(); });
    expect(sent(0)).toEqual({ url: '/api/pins/a/move', body: { overlordId: 'ovr-1', to: 'room' } });
    expect(sent(1)).toEqual({ url: '/api/pins/b/move', body: { overlordId: 'ovr-1', to: 'session' } });
  });

  it('the room view asks which session', async () => {
    const sessions = [{ sessionId: 's1', overlordId: 'ovr-1', proposedName: 'First' }, { sessionId: 's2', overlordId: 'ovr-2', proposedName: 'Second' }] as Session[];
    act(() => root.render(<PinBar pins={[mk('a')]} cwd="/repo" sessions={sessions} hideAdder />));
    act(() => tags()[0].click());
    expect(fetchMock).not.toHaveBeenCalled();
    const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(items.map(i => i.textContent)).toEqual(['First', 'Second']);
    await act(async () => { items[1].click(); });
    expect(sent().body).toEqual({ overlordId: 'ovr-2', to: 'session' });
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('says why a move failed, and does not report it as moved', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: 'no space there: at most 30 pins' }) });
    const onMoved = vi.fn();
    act(() => root.render(<PinLevel pinId="a" level="session" overlordId="ovr-1" onMoved={onMoved} />));
    await act(async () => { tags()[0].click(); });
    expect(tags()[0].textContent).toBe('Not moved');
    expect(tags()[0].title).toContain('at most 30 pins');
    expect(onMoved).not.toHaveBeenCalled();
  });

  it('a tag inside a link does not follow the link', () => {
    act(() => root.render(<PrChips refs={['o/r#1']} card badge={() => <PinLevel pinId="p" level="room" overlordId="ovr-1" />} />));
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    act(() => { tags()[0].dispatchEvent(ev); });
    expect(ev.defaultPrevented).toBe(true);
  });
});

describe('tickets, TODOs and the adder', () => {
  it('a detected ticket shows the room tag when the room holds it, else a pin-to-room icon', async () => {
    act(() => root.render(<JiraChips keys={['ABC-1', 'ABC-2']} baseUrl="https://jira.example" pinTo="ovr-1" pinRoom="/repo"
      badge={k => (k === 'ABC-2' ? <PinLevel pinId="r" level="room" overlordId="ovr-1" /> : undefined)} />));
    expect(tags()).toHaveLength(1);
    const icons = [...container.querySelectorAll<HTMLElement>('[aria-label="Pin to room"]')];
    expect(icons).toHaveLength(1);
    await act(async () => { icons[0].click(); });
    expect(sent().body).toEqual({ cwd: '/repo', url: 'https://jira.example/browse/ABC-1', kind: 'ticket' });
  });

  it('a session list shows the room TODOs too, and changes each where it lives', async () => {
    act(() => root.render(<TodoList pins={[todo]} overlordId="ovr-1" roomCwd="/repo" roomPins={[mk('rt', { url: '', kind: 'todo', text: 'for all' })]} />));
    expect(tags().map(t => t.textContent)).toEqual(['Session', 'Room']);
    const boxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    await act(async () => { boxes[1].click(); });
    expect(sent()).toMatchObject({ url: '/api/pins/rt', body: { cwd: '/repo', done: true } });
  });

  it('"Other" adds to the room unless the user picks the session', async () => {
    const addLink = async (pick?: 'session') => {
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="Pin a link or a note"]')!.click());
      act(() => [...container.querySelectorAll('button')].find(b => b.textContent === 'Link')!.click());
      if (pick) act(() => container.querySelector<HTMLButtonElement>(`button[data-level="${pick}"]`)!.click());
      const input = container.querySelector<HTMLInputElement>('input')!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'https://x.dev/a');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    };
    act(() => root.render(<PinAdder overlordId="ovr-1" allowNote />));
    await addLink();
    await addLink('session');
    await addLink();
    expect([0, 1, 2].map(i => sent(i).body.level)).toEqual(['room', 'session', 'room']);
  });
});
