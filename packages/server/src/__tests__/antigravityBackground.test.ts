import { describe, it, expect } from 'vitest';
import {
  antigravityBackground,
  antigravityFeed,
  antigravityTurnOpen,
  cronIntervalMs,
  parseAgySystemMessage,
  parseAntigravityLines,
} from '../session/antigravityTranscript.js';

// Shapes from a real agy transcript (Kaldris, 2026-12-18), shortened.
const CONV = 'af6ce6e8-a288-487d-a92d-eb63dcc0f4ec';
const sys = (i: number, at: string, sender: string, content: string) => ({
  step_index: i, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: at,
  content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=${at} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${content}\n</SYSTEM_MESSAGE>`,
});
const call = (i: number, at: string, name: string, args: Record<string, unknown>) => ({
  step_index: i, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at, tool_calls: [{ name, args }],
});
const generic = (i: number, at: string, content: string) => ({ step_index: i, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: at, content });
const reply = (i: number, at: string, content: string) => ({ step_index: i, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at, content });
const steps = (objs: object[]) => parseAntigravityLines(objs.map(o => JSON.stringify(o)));

const BG_CMD = [
  call(43, '2026-12-18T21:31:55Z', 'run_command', { CommandLine: 'python probe.py', WaitMsBeforeAsync: 5000, toolSummary: 'Probe endpoints' }),
  generic(44, '2026-12-18T21:32:02Z', `Created At: 2026-12-18T22:32:02+01:00\nTool is running as a background task with task id: ${CONV}/task-44\nTask Description: python probe.py`),
];
const FINISHED = (code: number) => sys(48, '2026-12-18T21:32:14Z', `${CONV}/task-44`, `Task id "${CONV}/task-44" finished with result: Duration: 9s Command exited with code ${code}. Command output: ERR /api/sessions`);

const SCHEDULE = [
  call(121, '2026-12-18T21:49:56Z', 'schedule', { CronExpression: '*/5 * * * *', MaxIterations: 12, Prompt: 'Sprawdź postęp sesji Overlord ovr-be12uc4f' }),
  generic(123, '2026-12-18T21:50:32Z', `Created At: 2026-12-18T22:50:32+01:00\nTool is running as a background task with task id: ${CONV}/task-123\nTask Description: Cron: */5 * * * *, Prompt: Sprawdź…`),
];
const RUN = (i: number, at: string) => sys(i, at, `${CONV}/task-123`, 'Sprawdź postęp sesji Overlord ovr-be12uc4f');
const T = (iso: string) => Date.parse(iso);

describe('parseAgySystemMessage', () => {
  it('reads the sender and the body without the wrapper', () => {
    const [s] = steps([FINISHED(0)]);
    const m = parseAgySystemMessage(s.content!);
    expect(m?.sender).toBe(`${CONV}/task-44`);
    expect(m?.content.startsWith(`Task id "${CONV}/task-44" finished`)).toBe(true);
    expect(m?.content).not.toContain('</SYSTEM_MESSAGE>');
  });
});

describe('cronIntervalMs', () => {
  it('knows plain intervals only', () => {
    expect(cronIntervalMs('*/5 * * * *')).toBe(300_000);
    expect(cronIntervalMs('* * * * *')).toBe(60_000);
    expect(cronIntervalMs('0 */2 * * *')).toBe(7_200_000);
    expect(cronIntervalMs('0 * * * *')).toBe(3_600_000);
    expect(cronIntervalMs('15 9 * * 1')).toBeUndefined();
    expect(cronIntervalMs('1,31 * * * *')).toBeUndefined();
  });
});

describe('antigravityBackground — commands', () => {
  it('a backgrounded run_command is a running task with its log file', () => {
    const bg = antigravityBackground(steps(BG_CMD), 'C:/brain/x/.system_generated/tasks', T('2026-12-18T21:32:05Z'));
    expect(bg.tasks).toEqual([{
      toolUseId: `${CONV}/task-44`, taskId: 'task-44', description: 'Probe endpoints', command: 'python probe.py',
      startedAt: '2026-12-18T21:31:55Z', outputFile: 'C:/brain/x/.system_generated/tasks/task-44.log',
    }]);
  });

  it('"finished" ends it: exit 0 completed, else failed', () => {
    const ok = antigravityBackground(steps([...BG_CMD, FINISHED(0)]), undefined, T('2026-12-18T21:33:00Z'));
    expect(ok.tasks).toEqual([]);
    expect(ok.statuses).toEqual({ [`${CONV}/task-44`]: 'completed' });
    expect([...ok.notes.values()]).toEqual([{ summary: 'task-44 finished · 9s · exit 0', status: 'completed' }]);
    const bad = antigravityBackground(steps([...BG_CMD, FINISHED(2)]), undefined, T('2026-12-18T21:33:00Z'));
    expect(bad.statuses[`${CONV}/task-44`]).toBe('failed');
    expect([...bad.notes.values()][0].status).toBe('error');
  });

  it('manage_task kill and the restart notice end tasks', () => {
    const killed = antigravityBackground(steps([...BG_CMD, call(45, '2026-12-18T21:32:10Z', 'manage_task', { Action: 'kill', TaskId: `${CONV}/task-44` })]), undefined, T('2026-12-18T21:33:00Z'));
    expect(killed.tasks).toEqual([]);
    expect(killed.statuses[`${CONV}/task-44`]).toBe('killed');
    const restart = antigravityBackground(steps([...BG_CMD, ...SCHEDULE, sys(101, '2026-12-18T21:52:00Z', 'system', '[Notice] All your subagents and background tasks have been stopped due to server restart. If you want…')]), undefined, T('2026-12-18T21:52:30Z'));
    expect(restart.tasks).toEqual([]);
    expect(restart.schedule).toBeUndefined();
    expect(restart.statuses[`${CONV}/task-44`]).toBe('stopped');
  });

  it('"was canceled" ends it as killed', () => {
    const bg = antigravityBackground(steps([...BG_CMD, sys(1281, '2026-12-19T13:09:01Z', `${CONV}/task-44`, `Task id "${CONV}/task-44" was canceled with result: Tool execution was canceled`)]), undefined, T('2026-12-19T13:09:30Z'));
    expect(bg.tasks).toEqual([]);
    expect(bg.statuses[`${CONV}/task-44`]).toBe('killed');
    expect([...bg.notes.values()]).toEqual([{ summary: 'task-44 cancelled', status: 'error' }]);
  });

  it('drops a task after 6 h without news', () => {
    expect(antigravityBackground(steps(BG_CMD), undefined, T('2026-12-19T04:00:00Z')).tasks).toEqual([]);
  });
});

describe('antigravityBackground — schedule', () => {
  const runs = [RUN(131, '2026-12-18T21:51:25Z'), RUN(149, '2026-12-18T21:56:22Z'), RUN(178, '2026-12-18T22:01:22Z')];

  it('next run = last run + cron interval, with the count', () => {
    const bg = antigravityBackground(steps([...SCHEDULE, ...runs]), undefined, T('2026-12-18T22:03:00Z'));
    expect(bg.schedule).toMatchObject({ taskId: `${CONV}/task-123`, done: 3, max: 12, setAt: T('2026-12-18T21:49:56Z'), fireAt: T('2026-12-18T22:06:22Z') });
    expect([...bg.notes.values()].map(n => n.summary)).toEqual(['⏱ Schedule check-in 1/12', '⏱ Schedule check-in 2/12', '⏱ Schedule check-in 3/12']);
  });

  it('ends on kill, on MaxIterations, and when runs stop for two intervals', () => {
    const kill = call(272, '2026-12-18T22:27:03Z', 'manage_task', { Action: 'kill', TaskId: `${CONV}/task-123` });
    expect(antigravityBackground(steps([...SCHEDULE, ...runs, kill]), undefined, T('2026-12-18T22:28:00Z')).schedule).toBeUndefined();
    const sched2 = [call(121, '2026-12-18T21:49:56Z', 'schedule', { CronExpression: '*/5 * * * *', MaxIterations: 3, Prompt: 'p' }), SCHEDULE[1]];
    expect(antigravityBackground(steps([...sched2, ...runs]), undefined, T('2026-12-18T22:03:00Z')).schedule).toBeUndefined();
    expect(antigravityBackground(steps([...SCHEDULE, ...runs]), undefined, T('2026-12-18T22:13:00Z')).schedule).toBeUndefined();
  });

  it('a non-interval cron uses the gap between the last two runs', () => {
    const odd = [call(121, '2026-12-18T21:49:56Z', 'schedule', { CronExpression: '1,6,11 * * * *', Prompt: 'p' }), SCHEDULE[1]];
    const bg = antigravityBackground(steps([...odd, ...runs]), undefined, T('2026-12-18T22:03:00Z'));
    expect(bg.schedule?.fireAt).toBe(T('2026-12-18T22:06:22Z'));
    const one = antigravityBackground(steps([...odd, runs[0]]), undefined, T('2026-12-18T21:52:00Z'));
    expect(one.schedule).toMatchObject({ done: 1, fireAt: undefined });
  });
});

describe('antigravityFeed with SYSTEM_MESSAGE', () => {
  it('shows each one as a task-notification line in order, and keeps tool output on its call', () => {
    const s = steps([...BG_CMD, FINISHED(0), reply(50, '2026-12-18T21:32:20Z', 'Gotowe.')]);
    const feed = antigravityFeed(s, 100).activityFeed;
    expect(feed.map(i => i.kind + (i.role ? `:${i.role}` : ''))).toEqual(['tool', 'message:user', 'message:assistant']);
    expect(feed[0].resultJson).toContain('background task');
    expect(feed[1].content).toBe('<task-notification><summary>task-44 finished · 9s · exit 0</summary><status>completed</status></task-notification>');
  });

  it('a subagent result is a line too', () => {
    const feed = antigravityFeed(steps([sys(786, '2026-12-18T23:36:38Z', '5c31921d-0542-4910-9102-fc0f9f9741d9', 'C:\\brain\\fela.jpg Shows: a portrait')]), 100).activityFeed;
    expect(feed[0].content).toContain('<summary>Subagent result · C:\\brain\\fela.jpg Shows: a portrait</summary>');
  });

  it('a SYSTEM_MESSAGE last means the agent is about to answer it', () => {
    expect(antigravityTurnOpen(steps([reply(1, '2026-12-18T21:00:00Z', 'x'), RUN(2, '2026-12-18T21:01:00Z')]))).toBe(true);
  });
});
