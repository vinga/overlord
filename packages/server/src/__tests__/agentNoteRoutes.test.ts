import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { appendNote, editNote, registerAgentNoteRoutes, NOTES_MAX_BYTES } from '../api/agentNoteRoutes.js';

describe('appendNote', () => {
  it('starts, separates paragraphs and continues lists', () => {
    expect(appendNote('', ' a ')).toBe('a');
    expect(appendNote('a\n', 'b')).toBe('a\n\nb');
    expect(appendNote('x\n- a\n', '- b')).toBe('x\n- a\n- b');
    expect(appendNote('- a', 'b')).toBe('- a\n\nb');
  });
});

describe('editNote', () => {
  it('replaces or removes one exact match', () => {
    expect(editNote('a b c', 'b', 'x')).toEqual({ notes: 'a x c' });
    expect(editNote('a b c', ' b', '')).toEqual({ notes: 'a c' });
  });
  it('refuses a missing, repeated or emptying match', () => {
    expect(editNote('abc', 'z', 'x')).toHaveProperty('error');
    expect(editNote('aaa', 'aa', 'x')).toHaveProperty('error');
    expect(editNote('abc', 'abc', ' ')).toHaveProperty('error');
  });
  it('refuses to drop most of a long note, but not a small change quoted with a lot of context', () => {
    const long = Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n');
    expect(editNote(long, long, 'gone')).toHaveProperty('error');
    expect(editNote(long, long, long.replace('line 30', 'LINE 30'))).toHaveProperty('notes');
  });
});

describe('/api/note', () => {
  let server: Server;
  let url: string;
  const store = { room: '', session: '' };
  let backups: string[] = [];
  let backupFails = false;

  beforeAll(async () => {
    const app = express();
    registerAgentNoteRoutes(app, {
      resolve: (src) => src.ptyId !== 'p' ? { status: 404, error: 'session not found' }
        : src.room ? { kind: 'room', cwd: '/r' } : { kind: 'session', ovrId: 'o' },
      read: (t) => store[t.kind],
      backup: (_t, notes) => { if (backupFails) throw new Error('disk'); backups.push(notes); return 'b.md'; },
      write: (t, notes) => { store[t.kind] = notes; return true; },
    });
    await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/note`;
  });
  afterAll(() => { server.close(); });
  beforeEach(() => { store.room = 'old'; store.session = 'mine'; backups = []; backupFails = false; });

  const post = (body: object) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  it('defaults to the room', async () => {
    expect((await post({ ptyId: 'p', mode: 'append', text: 'new' })).status).toBe(200);
    expect(store).toEqual({ room: 'old\n\nnew', session: 'mine' });
    expect(await (await fetch(`${url}?ptyId=p`)).json()).toMatchObject({ target: { kind: 'room' }, notes: 'old\n\nnew' });
  });

  it('writes the session notes on request', async () => {
    await post({ ptyId: 'p', level: 'session', mode: 'edit', old: 'mine', new: 'new' });
    expect(store).toEqual({ room: 'old', session: 'new' });
    expect(backups).toEqual(['mine']);
  });

  it('changes nothing when the backup fails', async () => {
    backupFails = true;
    expect((await post({ ptyId: 'p', mode: 'append', text: 'new' })).status).toBe(500);
    expect(store.room).toBe('old');
  });

  it('refuses bad input without writing', async () => {
    expect((await post({ ptyId: 'p', mode: 'append', text: ' ' })).status).toBe(400);
    expect((await post({ ptyId: 'p', mode: 'replace', text: 'a' })).status).toBe(400);
    expect((await post({ ptyId: 'p', mode: 'edit', old: 'nope', new: 'a' })).status).toBe(409);
    expect((await post({ ptyId: 'p', level: 'global', mode: 'append', text: 'a' })).status).toBe(400);
    expect((await post({ ptyId: 'zz', mode: 'append', text: 'a' })).status).toBe(404);
    expect((await post({ ptyId: 'p', mode: 'append', text: 'a'.repeat(NOTES_MAX_BYTES) })).status).toBe(413);
    expect(store).toEqual({ room: 'old', session: 'mine' });
  });
});
