import { expect, it, vi } from 'vitest';

const proc = {
  pid: 4242, cols: 80, rows: 24,
  resize: vi.fn((c: number, r: number) => { proc.cols = c; proc.rows = r; }),
  onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), kill: vi.fn(),
};
vi.mock('node-pty', () => ({ spawn: () => proc }));
const { PtyManager } = await import('../pty/ptyManager.js');
await new Promise(r => setTimeout(r, 0)); // let the dynamic node-pty import settle

it('resizes the PTY only when the size changes', () => {
  const mgr = new PtyManager();
  mgr.spawn('s', '/repo', 80, 24, [], process.execPath);
  mgr.resize('s', 80, 24);
  expect(proc.resize).not.toHaveBeenCalled();
  mgr.resize('s', 170, 45);
  mgr.resize('s', 170, 45);
  expect(proc.resize).toHaveBeenCalledTimes(1);
});
