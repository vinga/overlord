import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyTrim, isRealPrompt, keptLine, planTrim, planTrimLines, transcriptBackupPath } from '../session/transcriptTrim.js';
import { previewConversationTrim, trimConversation, type ConversationTrimDeps } from '../api/conversationTrimRoutes.js';
import type { Session } from '../types.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-21T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW - d * DAY).toISOString();

let seq = 0;
let last: string | null = null;
function chain(rec: Record<string, unknown>): string {
  const uuid = `u${++seq}`;
  const line = JSON.stringify({ parentUuid: last, isSidechain: false, uuid, sessionId: 'sid', ...rec });
  last = uuid;
  return line;
}
const lead = (type: string) => JSON.stringify({ type, sessionId: 'sid' });
const prompt = (text: string, age: number) => chain({ type: 'user', timestamp: daysAgo(age), message: { role: 'user', content: text } });
const reply = (text: string, age: number) => chain({ type: 'assistant', timestamp: daysAgo(age), message: { role: 'assistant', content: [{ type: 'text', text }] } });
const toolUse = (age: number) => chain({ type: 'assistant', timestamp: daysAgo(age), message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } });
const toolResult = (age: number) => chain({ type: 'user', timestamp: daysAgo(age), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } });

/** 40 d: a turn with a tool call · 10 d: a turn · 1 d: a turn. */
function sample(): string[] {
  seq = 0; last = null;
  return [
    lead('session-owner'),
    lead('queue-operation'),
    prompt('old secret MANGO', 40),
    toolUse(40),
    toolResult(40),
    reply('ok', 40),
    lead('queue-operation'),
    lead('api-request-route'),
    prompt('middle', 10),
    JSON.stringify({ type: 'api-request-blob', sessionId: 'sid', message: { content: [{ type: 'text', text: 'rendered: old secret MANGO' }] } }),
    reply('ok', 10),
    lead('queue-operation'),
    prompt('recent', 1),
    reply('ok', 1),
  ];
}

describe('isRealPrompt', () => {
  it('accepts typed text, as a string or a text block', () => {
    expect(isRealPrompt({ type: 'user', message: { content: 'hi' } })).toBe(true);
    expect(isRealPrompt({ type: 'user', message: { content: [{ type: 'text', text: 'hi' }] } })).toBe(true);
  });

  it('rejects tool results, command echoes, summaries, meta and subagent lines', () => {
    expect(isRealPrompt({ type: 'user', message: { content: [{ type: 'tool_result' }] } })).toBe(false);
    expect(isRealPrompt({ type: 'user', message: { content: '<command-name>/compact</command-name>' } })).toBe(false);
    expect(isRealPrompt({ type: 'user', isCompactSummary: true, message: { content: 'This session is being continued' } })).toBe(false);
    expect(isRealPrompt({ type: 'user', isMeta: true, message: { content: 'caveat' } })).toBe(false);
    expect(isRealPrompt({ type: 'user', isSidechain: true, message: { content: 'hi' } })).toBe(false);
    expect(isRealPrompt({ type: 'assistant', message: { content: 'hi' } })).toBe(false);
  });
});

describe('planTrimLines', () => {
  it('cuts at the first prompt inside the window, taking its lead lines along', () => {
    const r = planTrimLines(sample(), NOW - 30 * DAY);
    expect(r).toEqual({ ok: true, plan: { cutLine: 6, firstKeptLine: 8, turnsRemoved: 1, turnsKept: 2, oldestRemovedMs: NOW - 40 * DAY, firstKeptMs: NOW - 10 * DAY, keptHasCompactSummary: false } });
  });

  it('a tighter window removes more turns', () => {
    const r = planTrimLines(sample(), NOW - 7 * DAY);
    expect(r.ok && r.plan).toMatchObject({ cutLine: 11, firstKeptLine: 12, turnsRemoved: 2, turnsKept: 1 });
  });

  it('never cuts on a tool result', () => {
    const lines = sample();
    // the tool result is the only "user" line inside the window besides the real prompts
    const r = planTrimLines(lines.slice(0, 6), NOW - 50 * DAY);
    expect(r).toEqual({ ok: false, reason: 'nothing-older' });
    const r2 = planTrimLines(lines, NOW - 30 * DAY);
    expect(r2.ok && JSON.parse(lines[r2.plan.firstKeptLine]).message.content).toBe('middle');
  });

  it('refuses when nothing is older', () => {
    expect(planTrimLines(sample(), NOW - 60 * DAY)).toEqual({ ok: false, reason: 'nothing-older' });
  });

  it('refuses when every turn is older', () => {
    expect(planTrimLines(sample(), NOW)).toEqual({ ok: false, reason: 'everything-older' });
  });

  it('flags a compact summary that stays in the kept part', () => {
    const lines = sample();
    lines.push(chain({ type: 'user', isCompactSummary: true, timestamp: daysAgo(1), message: { role: 'user', content: 'This session is being continued' } }));
    const r = planTrimLines(lines, NOW - 30 * DAY);
    expect(r.ok && r.plan.keptHasCompactSummary).toBe(true);
    expect(r.ok && r.plan.turnsKept).toBe(2); // the summary is not a turn
  });
});

describe('keptLine', () => {
  it('roots the first kept prompt, drops request records, leaves no dangling parents', () => {
    const lines = sample();
    const r = planTrimLines(lines, NOW - 30 * DAY);
    if (!r.ok) throw new Error('expected a plan');
    const kept = lines.map((l, i) => keptLine(l, i, r.plan)).filter((l): l is string => l !== undefined);
    const recs = kept.map(l => JSON.parse(l));
    expect(kept.join('\n')).not.toContain('MANGO');
    expect(recs.some(x => x.type === 'api-request-blob')).toBe(false);
    expect(recs.find(x => x.type === 'user').parentUuid).toBeNull();
    const uuids = new Set(recs.map(x => x.uuid).filter(Boolean));
    expect(recs.filter(x => x.parentUuid && !uuids.has(x.parentUuid))).toEqual([]);
    // a type name inside message text does not get a line dropped
    const quoted = chain({ type: 'user', timestamp: daysAgo(0), message: { role: 'user', content: 'what is "type":"api-request-blob"?' } });
    expect(keptLine(quoted, 99, r.plan)).toBe(quoted);
  });
});

describe('file trim and routes', () => {
  // transcriptBackupPath resolves under os.homedir(): a fake $HOME keeps the
  // real ~/.claude/overlord untouched.
  let HOME: string;
  let file: string;
  const REAL_HOME = process.env.HOME;

  beforeEach(() => {
    HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-conv-trim-'));
    process.env.HOME = HOME;
    file = path.join(HOME, 'sid.jsonl');
    fs.writeFileSync(file, sample().join('\n') + '\n');
  });
  afterEach(() => {
    process.env.HOME = REAL_HOME;
    fs.rmSync(HOME, { recursive: true, force: true });
  });

  function deps(over: Partial<Session> = {}, extra: Partial<ConversationTrimDeps> = {}) {
    const session = { sessionId: 'sid', overlordId: 'ovr-1', provider: 'claude', sessionType: 'embedded', state: 'waiting', pid: 4242, cwd: HOME, transcriptPath: file, ...over } as Session;
    const calls = { closed: 0, after: 0 };
    let alive = true;
    const d: ConversationTrimDeps = {
      getSession: (id) => (id === 'sid' || id === 'ovr-1' ? session : undefined),
      transcriptPath: (s) => s.transcriptPath ?? null,
      hasPty: () => true,
      closeSession: () => { calls.closed++; alive = false; },
      isPidAlive: () => alive,
      afterTrim: () => { calls.after++; },
      now: () => NOW,
      exitWaitMs: 300,
      ...extra,
    };
    return { d, calls };
  }

  it('applyTrim backs the file up and rewrites it in place', async () => {
    const before = fs.readFileSync(file, 'utf8');
    const ino = fs.statSync(file).ino;
    const r = await planTrim(file, NOW - 30 * DAY);
    if (!r.ok) throw new Error('expected a plan');
    const backup = transcriptBackupPath('ovr-1', 'sid');
    const { linesKept } = await applyTrim(file, r.plan, backup);
    expect(fs.readFileSync(backup, 'utf8')).toBe(before);
    const after = fs.readFileSync(file, 'utf8');
    expect(after).not.toContain('MANGO');
    expect(after.trimEnd().split('\n').length).toBe(linesKept);
    expect(linesKept).toBe(7);
    expect(fs.statSync(file).ino).toBe(ino);
    expect(fs.readdirSync(path.dirname(backup))).toEqual(['sid.jsonl']);
  });

  it('preview reports without touching the file', async () => {
    const before = fs.readFileSync(file, 'utf8');
    const { d, calls } = deps();
    expect(await previewConversationTrim(d, 'ovr-1', '30')).toMatchObject({ status: 200, body: { days: 30, turnsRemoved: 1, turnsKept: 2 } });
    expect(await previewConversationTrim(d, 'sid', 7)).toMatchObject({ status: 200, body: { turnsRemoved: 2, turnsKept: 1 } });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(calls).toEqual({ closed: 0, after: 0 });
  });

  it('trims a live session: closes it first, reports wasLive', async () => {
    const { d, calls } = deps();
    const r = await trimConversation(d, 'sid', 30);
    expect(r).toMatchObject({ status: 200, body: { ok: true, wasLive: true, turnsRemoved: 1, sessionId: 'sid' } });
    expect(calls).toEqual({ closed: 1, after: 1 });
    expect(fs.readFileSync(file, 'utf8')).not.toContain('MANGO');
    expect(fs.existsSync(transcriptBackupPath('ovr-1', 'sid'))).toBe(true);
  });

  it('trims a closed session without closing anything', async () => {
    const { d, calls } = deps({ state: 'closed' });
    expect(await trimConversation(d, 'sid', 30)).toMatchObject({ status: 200, body: { wasLive: false } });
    expect(calls.closed).toBe(0);
  });

  it('refuses and changes nothing: busy, other provider, bad days, no PTY, nothing older', async () => {
    const before = fs.readFileSync(file, 'utf8');
    expect(await trimConversation(deps({ state: 'working' }).d, 'sid', 30)).toMatchObject({ status: 409, body: { reason: 'busy' } });
    expect(await trimConversation(deps({ provider: 'codex' }).d, 'sid', 30)).toMatchObject({ status: 400 });
    expect(await trimConversation(deps({ sessionType: 'note' }).d, 'sid', 30)).toMatchObject({ status: 400 });
    expect(await trimConversation(deps().d, 'sid', 5)).toMatchObject({ status: 400 });
    expect(await trimConversation(deps().d, 'nope', 30)).toMatchObject({ status: 404 });
    expect(await trimConversation(deps({}, { hasPty: () => false }).d, 'sid', 30)).toMatchObject({ status: 409, body: { reason: 'not-embedded' } });
    expect(await trimConversation(deps({}, { now: () => NOW - 35 * DAY }).d, 'sid', 7)).toMatchObject({ status: 409, body: { reason: 'nothing-older' } });
    expect(await trimConversation(deps({}, { now: () => NOW + 60 * DAY }).d, 'sid', 30)).toMatchObject({ status: 409, body: { reason: 'everything-older' } });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(HOME, '.claude'))).toBe(false);
  });

  it('does not trim under a process that will not exit', async () => {
    const before = fs.readFileSync(file, 'utf8');
    const { d, calls } = deps({}, { isPidAlive: () => true });
    expect(await trimConversation(d, 'sid', 30)).toMatchObject({ status: 500, body: { wasLive: true } });
    expect(calls.after).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });
});
