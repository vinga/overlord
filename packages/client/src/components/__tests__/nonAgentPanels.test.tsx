// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Room, Session } from '../../types';

const editorMock = vi.hoisted(() => ({
  onChange: undefined as undefined | ((text: string) => void),
  editor: { commands: { setContent: vi.fn(), focus: vi.fn() } },
}));
vi.mock('../MarkdownEditor', () => ({
  useMarkdownEditor: (opts: { onChange: (text: string) => void }) => {
    editorMock.onChange = opts.onChange;
    return { editor: editorMock.editor, openLinkEditor: vi.fn(), handleKeyDown: vi.fn(), linkBar: null };
  },
  MarkdownToolbar: () => null,
  MarkdownEditorContent: () => null,
}));
vi.mock('../XtermTerminal', () => ({ XtermTerminal: () => null }));
import { NotePanel } from '../NotePanel';
import { PtyTerminalPanel } from '../PtyTerminalPanel';

let container: HTMLDivElement;
let root: Root;
const session = (type: 'note' | 'raw') => ({
  sessionId: `${type}-test`, overlordId: `${type}-test`, proposedName: type === 'note' ? 'My note' : 'My shell',
  sessionType: type, state: 'waiting', cwd: '/workspace', pid: 123, startedAt: 0,
  lastActivity: '2026-11-29T07:00:00Z',
  color: 'hsl(30, 75%, 55%)', subagents: [],
} as Session);
const room = (s: Session): Room => ({ id: 'workspace', name: 'Workspace', cwd: '/workspace', sessions: [s] });
const click = async (title: string) => {
  const button = Array.from(document.querySelectorAll('button')).find(button => button.title === title || button.textContent === title);
  expect(button, title).toBeTruthy();
  await act(async () => button!.click());
};
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 0));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ content: '', lines: 0, rooms: [{ id: 'other', name: 'Other room', cwd: '/other', sessionCount: 0 }] }) })));
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('note and shell session menus', () => {
  it.each(['Existing group', 'Keep current group', 'Move without group'])('moves to a room with optional group: %s', async choice => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ rooms: [
      { id: 'other', name: 'Other room', cwd: '/other', sessionCount: 2, groups: ['Existing group'] },
    ] }) }));
    vi.stubGlobal('fetch', fetchMock);
    const s = { ...session('raw'), group: 'Original group' };
    await act(async () => root.render(<PtyTerminalPanel sessionId={s.sessionId} session={s} room={room(s)} isExited={false}
      sendInput={vi.fn()} resizePty={vi.fn()} registerOutputHandler={() => () => {}} onKill={vi.fn()} />));
    await click('Options'); await click('Move to room…'); await click('/other');
    expect(fetchMock.mock.calls.some(c => (c as unknown[])[0] === '/api/sessions/room')).toBe(false);
    expect(document.body.textContent).toContain('Existing group');
    const button = [...document.querySelectorAll('button')].find(b => b.textContent?.startsWith(choice))!;
    await act(async () => button.click());
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/room', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ sessionId: 'raw-test', room: '/other',
        ...(choice === 'Existing group' ? { group: choice } : choice === 'Move without group' ? { group: null } : {}),
      }),
    }));
  });

  it('keeps the picker and its error visible if moving to a group fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: url !== '/api/sessions/room', status: 409,
      json: async () => url === '/api/rooms' ? { rooms: [
        { id: 'other', name: 'Other room', cwd: '/other', sessionCount: 1, groups: ['Gone'] },
      ] } : { error: 'The selected group no longer exists' },
    })));
    const s = session('raw');
    await act(async () => root.render(<PtyTerminalPanel sessionId={s.sessionId} session={s} room={room(s)} isExited={false}
      sendInput={vi.fn()} resizePty={vi.fn()} registerOutputHandler={() => () => {}} onKill={vi.fn()} />));
    await click('Options'); await click('Move to room…'); await click('/other'); await click('Gone');
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('no longer exists');
    expect(document.body.textContent).toContain('Move without group');
  });

  it('gives notes the regular menu and enables moving to a room or group', async () => {
    const s = session('note');
    const navigate = vi.fn();
    await act(async () => root.render(<NotePanel sessionId={s.sessionId} session={s} room={room(s)} onNavigateRoom={navigate}
      onDelete={vi.fn()} onCloseNote={vi.fn()} onArchive={vi.fn()} panelSize={600} onPanelSizeChange={vi.fn()} />));
    await click('/workspace');
    expect(navigate).toHaveBeenCalledWith('/workspace', true);
    await click('Options');
    expect(document.body.textContent).toContain('Move to room…');
    expect(document.body.textContent).toContain('Move to group…');
    expect(document.body.textContent).toContain('Archive');
    expect(document.body.textContent).not.toContain('Continue with…');
    expect(document.body.textContent).not.toContain('Merge conversation…');
    await click('Move to room…');
    await click('/other');
    expect(fetch).toHaveBeenCalledWith('/api/sessions/room', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ sessionId: 'note-test', room: '/other' }),
    }));
  });

  it.each(['queued', 'in-flight'])('waits for a %s note save before closing it', async phase => {
    if (phase === 'in-flight') vi.useFakeTimers();
    const s = session('note');
    const close = vi.fn();
    let finishSave!: (value: { ok: boolean }) => void;
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'PUT' && url.startsWith('/api/notes/')) return new Promise(resolve => { finishSave = resolve; });
      return Promise.resolve({ ok: true, json: async () => ({ content: '' }) });
    }));
    await act(async () => root.render(<NotePanel sessionId={s.sessionId} session={s} room={room(s)}
      onDelete={vi.fn()} onCloseNote={close} panelSize={600} onPanelSizeChange={vi.fn()} />));
    act(() => editorMock.onChange!('Unsaved text'));
    if (phase === 'in-flight') await act(async () => { vi.advanceTimersByTime(800); });
    await click('Options'); await click('Close');
    expect(close).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith('/api/notes/note-test', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ content: 'Unsaved text' }) }));
    await act(async () => finishSave({ ok: true }));
    expect(close).toHaveBeenCalledWith('note-test');
  });

  it('keeps a note open when saving before archive fails', async () => {
    const s = session('note');
    const archive = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => ({ ok: init?.method !== 'PUT', json: async () => ({ content: '' }) })));
    await act(async () => root.render(<NotePanel sessionId={s.sessionId} session={s} room={room(s)}
      onDelete={vi.fn()} onArchive={archive} panelSize={600} onPanelSizeChange={vi.fn()} />));
    act(() => editorMock.onChange!('Keep my edits'));
    await click('Options'); await click('Archive');
    expect(archive).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Save failed');
  });

  it('gives shells the same room/group menu and keeps Close separate from Delete', async () => {
    const s = session('raw');
    const close = vi.fn(); const remove = vi.fn();
    await act(async () => root.render(<PtyTerminalPanel sessionId={s.sessionId} session={s} room={room(s)} isExited={false}
      sendInput={vi.fn()} resizePty={vi.fn()} registerOutputHandler={() => () => {}} onKill={remove} onCloseShell={close} />));
    await click('Options');
    expect(document.body.textContent).toContain('Move to room…');
    expect(document.body.textContent).toContain('Move to group…');
    expect(document.body.textContent).not.toContain('Continue with…');
    await click('Close');
    expect(close).toHaveBeenCalledWith('raw-test');
    expect(remove).not.toHaveBeenCalled();
    await click('Options'); await click('Delete');
    expect(remove).toHaveBeenCalledWith('raw-test');
  });
});
