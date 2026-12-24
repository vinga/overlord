import { afterEach, describe, expect, it, vi } from 'vitest';

let feed: (d: string) => void = () => {};
vi.mock('node-pty', () => ({
  spawn: () => ({
    pid: 4242,
    onData: (cb: (d: string) => void) => { feed = cb; },
    onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn(),
  }),
}));

const { PtyManager } = await import('../pty/ptyManager.js');
const { wirePtyEvents } = await import('../pty/ptyEvents.js');
const { disposeGrid, flushGrid, readGridText } = await import('../pty/screenGrid.js');
await new Promise(r => setTimeout(r, 0)); // let the dynamic node-pty import settle

const ID = 'codex-grid';
const at = (row: number, text: string) => `\x1b[${row};1H${text}`;
const lines = async () => {
  await flushGrid(ID);
  return (readGridText(ID) ?? '').split('\n');
};

function manager() {
  const mgr = new PtyManager();
  const stateManager = new Proxy({}, { get: () => () => undefined });
  wirePtyEvents({
    ptyManager: mgr, stateManager,
    ptyToOvr: new Map(), ovrToPty: new Map(), ptyOutputBuffer: new Map(), wsSessionMap: new Map(),
    PTY_BUFFER_MAX_CHUNKS: 100,
    linkageTracker: { trackPid: vi.fn() },
    broadcastTerminalOutput: vi.fn(), broadcastRaw: vi.fn(), sendToClient: vi.fn(),
  } as unknown as Parameters<typeof wirePtyEvents>[0]);
  return mgr;
}

afterEach(() => disposeGrid(ID));

describe('the screen grid has the size of its PTY', () => {
  it('from the first output, and after each resize', async () => {
    const mgr = manager();
    mgr.spawn(ID, '/repo', 80, 24, [], process.execPath);
    // A row past the end of the screen clamps to the last one.
    feed(at(60, 'bottom'));
    expect((await lines()).indexOf('bottom')).toBe(23);

    mgr.resize(ID, 80, 40);
    feed('\x1b[2J' + at(60, 'lower'));
    expect((await lines()).indexOf('lower')).toBe(39);
  });

  it('a resize of a terminal that is gone creates no grid', async () => {
    const mgr = manager();
    const sizes = vi.fn();
    mgr.on('size', sizes);
    mgr.resize('gone', 80, 24);
    expect(sizes).not.toHaveBeenCalled();
  });
});
