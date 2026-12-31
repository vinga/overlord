// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { keepSelectedOnDoubleClick } from '../../hooks/useRoomPrefix';

function setup() {
  const input = document.createElement('input');
  input.value = 'Na codexie dalej';
  document.body.append(input);
  const clicked = { current: false };
  input.addEventListener('mousedown', e => keepSelectedOnDoubleClick(
    { detail: e.detail, currentTarget: input, preventDefault: () => e.preventDefault() }, clicked, ''));
  const press = (detail: number) => {
    const e = new MouseEvent('mousedown', { bubbles: true, cancelable: true, detail });
    input.dispatchEvent(e);
    return e.defaultPrevented;
  };
  return { input, press };
}

describe('double-click on a session name', () => {
  it('keeps the whole name selected when the second click lands in the new input', () => {
    const { input, press } = setup();
    input.setSelectionRange(3, 10);
    expect(press(2)).toBe(true);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
  });

  it('leaves clicks that start inside the input to the browser', () => {
    const { press } = setup();
    expect(press(1)).toBe(false);
    expect(press(2)).toBe(false);
  });
});
