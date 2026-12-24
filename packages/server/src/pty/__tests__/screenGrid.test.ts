import { describe, it, expect, afterEach } from 'vitest';
import { feedGrid, resizeGrid, readGridText, flushGrid, disposeGrid } from '../screenGrid.js';

// Absolute cursor addressing — exactly what the Claude TUI emits. Row is 1-based.
const at = (row: number, text: string) => `\x1b[${row};1H${text}`;

const KEY = 'test-grid';

// xterm parses on its own queue; production readers poll 3s later, tests can't.
const read = async (): Promise<string> => {
  await flushGrid(KEY);
  return readGridText(KEY) ?? '';
};

afterEach(() => disposeGrid(KEY));

describe('grid geometry follows the PTY', () => {
  it('drops rows below the new height, so an old frame cannot sit there forever', async () => {
    // Frame painted while the grid was 60 rows tall: a modal parked near the bottom.
    feedGrid(KEY, at(50, 'Enter to confirm  Esc to cancel'));
    expect(await read()).toContain('Enter to confirm');

    // The terminal is really 24 rows. Before this fix the grid stayed 60 and rows
    // 25..60 were never repainted again — the modal read as live for the rest of
    // the session, and permissionChecker kept surfacing it as a pending question.
    resizeGrid(KEY, 80, 24);
    feedGrid(KEY, '\x1b[2J' + at(1, 'Crafting...'));

    const text = await read();
    expect(text).toContain('Crafting...');
    expect(text).not.toContain('Enter to confirm');
  });

  it('creates the grid at the requested size when called before any output', async () => {
    resizeGrid(KEY, 100, 30);
    // Row 40 does not exist in a 30-row screen: the write clamps to the last row.
    feedGrid(KEY, at(40, 'clamped'));
    const text = await read();
    expect(text.split('\n').length).toBeLessThanOrEqual(30);
    expect(text).toContain('clamped');
  });

  it('ignores nonsense dimensions instead of throwing', async () => {
    feedGrid(KEY, 'hello');
    resizeGrid(KEY, 0, 0);
    resizeGrid(KEY, NaN, NaN);
    expect(await read()).toContain('hello');
  });
});
