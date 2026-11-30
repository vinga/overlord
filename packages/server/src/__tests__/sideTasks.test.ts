import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as os from 'os';
import * as fs from 'fs';
import { join } from 'path';

// sessionStore resolves its baseDir from $HOME — stub it before importing.
const TMP = fs.mkdtempSync(join(os.tmpdir(), 'ovr-side-'));
process.env.HOME = TMP;
process.env.USERPROFILE = TMP;

const runClaudeQuery = vi.fn();
vi.mock('../ai/claudeQuery.js', () => ({ runClaudeQuery, NO_TOOLS_ARGS: ['--strict-mcp-config'] }));

const { turnFromLine, buildConversationExcerpt, cleanTitle, runSideTask } = await import('../ai/sideTasks.js');
const { StateManager } = await import('../session/stateManager.js');
const { sessionStore } = await import('../session/sessionStore.js');

const line = (o: unknown) => JSON.stringify(o);
const user = (text: string, extra: object = {}) => line({ type: 'user', message: { role: 'user', content: text }, ...extra });
const assistant = (blocks: unknown[]) => line({ type: 'assistant', message: { role: 'assistant', content: blocks } });

function writeTranscript(lines: string[]): string {
  const p = join(TMP, `t-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

describe('turnFromLine', () => {
  it('keeps user and assistant text only', () => {
    expect(turnFromLine(user('fix the router'))).toEqual({ role: 'user', text: 'fix the router' });
    expect(turnFromLine(assistant([{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Done.' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }])))
      .toEqual({ role: 'assistant', text: 'Done.' });
  });

  it('drops tool results, skill expansions and harness noise', () => {
    expect(turnFromLine(line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'BIG OUTPUT' }] } }))).toBeNull();
    expect(turnFromLine(user('skill doc with ABC-1', { isMeta: true }))).toBeNull();
    expect(turnFromLine(user('<command-name>/clear</command-name>'))).toBeNull();
    expect(turnFromLine('not json')).toBeNull();
  });

  it('reads codex rollout messages', () => {
    expect(turnFromLine(line({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } })))
      .toEqual({ role: 'assistant', text: 'ok' });
  });
});

describe('buildConversationExcerpt', () => {
  it('returns the whole conversation when it fits', () => {
    const p = writeTranscript([user('goal'), assistant([{ type: 'text', text: 'answer' }])]);
    expect(buildConversationExcerpt(p)).toBe('USER: goal\n\nASSISTANT: answer');
  });

  it('keeps the first user message when the tail is cut', () => {
    const lines = [user('ORIGINAL GOAL')];
    for (let i = 0; i < 50; i++) lines.push(assistant([{ type: 'text', text: `step ${i} `.repeat(20) }]));
    const out = buildConversationExcerpt(writeTranscript(lines), 1_000);
    expect(out.startsWith('USER: ORIGINAL GOAL')).toBe(true);
    expect(out).toContain('earlier conversation omitted');
    expect(out).toContain('step 49');
    expect(out).not.toContain('step 0 ');
  });
});

describe('cleanTitle', () => {
  it('takes the first line and strips quotes and a period', () => {
    expect(cleanTitle('"ABC-1 Router retries on refused."\nextra')).toBe('ABC-1 Router retries on refused');
    expect(cleanTitle('\n# Title here')).toBe('Title here');
  });
});

describe('runSideTask', () => {
  beforeEach(() => runClaudeQuery.mockReset());

  it('sends the excerpt with ticket context to the hidden worker, at priority', async () => {
    runClaudeQuery.mockResolvedValue('"My title."');
    const p = writeTranscript([user('fix the router')]);
    await expect(runSideTask('title', p, { jiraKeys: ['ABC-1'], branch: 'ABC-1-x' })).resolves.toBe('My title');
    const [prompt, , , opts] = runClaudeQuery.mock.calls[0];
    expect(prompt).toContain('USER: fix the router');
    expect(prompt).toContain('Tickets in this session: ABC-1');
    expect(prompt).toContain('Git branch: ABC-1-x');
    expect(opts).toMatchObject({ priority: true, model: 'haiku' });
  });

  it('fails on an empty conversation without calling the worker', async () => {
    const p = writeTranscript([line({ type: 'system' })]);
    await expect(runSideTask('summary', p, {})).rejects.toThrow('empty');
    expect(runClaudeQuery).not.toHaveBeenCalled();
  });
});

describe('stateManager side results', () => {
  it('keeps every summary across rebuilds and sends focused history newest first', () => {
    const sid = 'sid-history';
    const sm = new StateManager(() => {});
    sm.addOrUpdate({ pid: 0, sessionId: sid, cwd: '/tmp/summary-history', startedAt: Date.now() });
    // More than the former five-summary limit; include identical text as distinct runs.
    for (let i = 0; i < 7; i++) sm.addSideSummary(sid, i < 2 ? 'Same summary' : `Summary ${i}`, 1_000 + i);
    const ovr = sm.getSession(sid)!.overlordId!;
    expect(sessionStore.getByOverlordId(ovr)?.sideSummaries).toHaveLength(7);
    const rebuilt = new StateManager(() => {});
    rebuilt.addOrUpdate({ pid: 0, sessionId: sid, cwd: '/tmp/summary-history', startedAt: Date.now() });
    const focused = rebuilt.getSnapshot(ovr).rooms.flatMap(r => r.sessions).find(s => s.sessionId === sid)!;
    expect(focused.summaryHistory?.map(s => s.content)).toEqual([
      'Summary 6', 'Summary 5', 'Summary 4', 'Summary 3', 'Summary 2', 'Same summary', 'Same summary',
    ]);
    expect(focused.lastSummary).toEqual(focused.summaryHistory![0]);
    expect(rebuilt.getSession(sid)!.sideItems?.[0].timestamp).toBe(new Date(1_000).toISOString());
    const unfocused = rebuilt.getSnapshot().rooms.flatMap(r => r.sessions).find(s => s.sessionId === sid)!;
    expect(unfocused.summaryHistory).toBeUndefined();
  });

  it('renames, and keeps a summary in the feed and on the record', () => {
    const sm = new StateManager(() => {});
    sm.addOrUpdate({ pid: 0, sessionId: 'sid-side', cwd: '/tmp/side-room', startedAt: Date.now() });
    const s = sm.getSession('sid-side')!;
    expect(sm.applySideTitle('sid-side', 'New title')).toBe(true);
    expect(sm.getSession('sid-side')!.proposedName).toBe('New title');

    expect(sm.addSideSummary('sid-side', '### 🎯 Goal\nFix it', 1_000)).toBe(true);
    expect(s.activityFeed?.at(-1)).toMatchObject({ kind: 'summary', content: '### 🎯 Goal\nFix it' });
    expect(sessionStore.getByOverlordId(s.overlordId!)?.sideSummaries).toEqual([
      { content: '### 🎯 Goal\nFix it', timestamp: new Date(1_000).toISOString() },
    ]);

    // A rebuild (fresh manager, e.g. after restart) seeds it from the record.
    const sm2 = new StateManager(() => {});
    sm2.addOrUpdate({ pid: 0, sessionId: 'sid-side', cwd: '/tmp/side-room', startedAt: Date.now() });
    expect(sm2.getSession('sid-side')!.sideItems).toHaveLength(1);
  });
});
