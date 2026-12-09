// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Composer } from '../Composer';

let deliverText: (text: string) => void;
vi.mock('../useDictation', () => ({
  DEFAULT_DICTATION_LANGS: [{ code: 'en-US', label: 'EN' }],
  SPOKEN_QUESTION_MARK: ['question mark'],
  useDictation: (onText: (text: string) => void) => {
    deliverText = onText;
    return { supported: true, listening: true, lang: 'en-US', error: null, debug: '',
      start: () => {}, stop: () => {}, setLang: () => {} };
  },
}));
let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ voiceInput: {} }) })));
  sessionStorage.clear();
  host = document.createElement('div'); document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<Composer draftKey="test" connected compacting={false} onSend={() => true} />));
});
afterEach(() => {
  act(() => root.unmount()); host.remove(); sessionStorage.clear(); vi.unstubAllGlobals();
});
it('follows new dictated words to the end of a long draft without opening the keyboard', () => {
  const input = host.querySelector('textarea')!;
  Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 800 });
  act(() => deliverText('Long dictated draft. '.repeat(100)));
  expect(input.scrollTop).toBe(800);
  expect(input.selectionStart).toBe(input.value.length);
  expect(document.activeElement).not.toBe(input);
  Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 1000 });
  act(() => deliverText(input.value + 'More words.'));
  expect(input.scrollTop).toBe(1000);
});
it('preserves manual editing and scroll position after a repeated dictation result', () => {
  const input = host.querySelector('textarea')!;
  Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 800 });
  act(() => deliverText('Draft to edit'));
  act(() => deliverText('Draft to edit'));
  input.scrollTop = 35;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Edited draft');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(input.scrollTop).toBe(35);
  expect(input.value).toBe('Edited draft');
});
