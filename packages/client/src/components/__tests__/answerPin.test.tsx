// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionView } from '../../types';
import { answerPinId, answerPinTime, answerTitle, isAnswerPin } from '../../lib/answerPin';
import { PinAnswerButton } from '../detail/PinAnswerButton';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const TS = '2026-12-31T16:50:24.123Z';
const pin = (ts: string): SessionView => ({ surfaceId: answerPinId(ts), component: 'Markdown', title: 'T', updatedAt: 1, source: 'push', data: { markdown: 'x' } });

let host: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, json: async () => ({}) }));
beforeEach(() => { fetchMock.mockClear(); vi.stubGlobal('fetch', fetchMock); host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const show = (views?: SessionView[]) => act(() => root.render(<PinAnswerButton overlordId="ovr-1" timestamp={TS} markdown={'## Hello **you**\n\ntext'} views={views} />));
const click = () => act(async () => { host.querySelector('button')!.click(); });

describe('answer pins', () => {
  it('round-trips the time through a valid surface id', () => {
    const id = answerPinId(TS);
    expect(id).toMatch(/^[\w.-]{1,40}$/);
    expect(isAnswerPin(id)).toBe(true);
    expect(isAnswerPin('answer-key')).toBe(false);
    expect(answerPinTime(id)?.toISOString()).toBe('2026-12-31T16:50:24.000Z');
  });
  it('titles from the first line that says something', () => {
    expect(answerTitle('<!--ovr:x-->\n\n| a |\n## Hello **you**:')).toBe('Hello you');
    expect(answerTitle('- see [docs](http://x) in snake_case')).toBe('see docs in snake_case');
    expect(answerTitle('```\ncode')).toBe('code');
    expect(answerTitle('')).toBe('Pinned answer');
  });
  it('pins the whole text', async () => {
    show(); await click();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/views');
    expect(JSON.parse(String(init!.body))).toEqual({ overlordId: 'ovr-1', level: 'room', surfaceId: answerPinId(TS), component: 'Markdown', title: 'Hello you', data: { markdown: '## Hello **you**\n\ntext' } });
    expect(host.querySelector('button')!.getAttribute('aria-pressed')).toBe('true');
  });
  it('unpins a pinned answer', async () => {
    show([pin(TS)]); await click();
    expect(fetchMock.mock.calls[0][1]?.method).toBe('DELETE');
  });
  it('unpins a room answer from the room', async () => {
    act(() => root.render(<PinAnswerButton overlordId="ovr-1" timestamp={TS} markdown="x" roomCwd="/r" roomAnswers={[{ surfaceId: answerPinId(TS), title: 'T', updatedAt: 1 }]} />));
    expect(host.querySelector('button')!.getAttribute('aria-pressed')).toBe('true');
    await click();
    expect(fetchMock.mock.calls.map(c => [c[0], c[1]?.method])).toEqual([[`/api/views/${answerPinId(TS)}?level=room&cwd=%2Fr`, 'DELETE']]);
  });
  it('says why a full room refuses', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'at most 20 pinned answers per room; remove one first' }) });
    show(); await click();
    expect(host.querySelector('[role=alert]')?.textContent).toBe('This room is full (20 pinned answers): remove one first');
    expect(host.querySelector('button')!.getAttribute('aria-pressed')).toBe('false');
  });
});
