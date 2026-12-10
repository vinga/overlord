import { describe, it, expect } from 'vitest';
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  buildAntigravityResumeArgs,
  buildAntigravityResumeCommand,
  buildAntigravitySpawnArgs,
  isAntigravityTranscriptPath,
  parseAgyLogConversationId,
  parsePresenceLockIds,
  resolveAgyBin,
} from '../session/antigravitySession.js';
import { antigravityFeed, antigravityPendingQuestion, antigravityState, antigravityUserText, parseAntigravityLines } from '../session/antigravityTranscript.js';

const ID = '1e7ccf24-e2ba-46aa-a728-3f23858573b0';

// Shape copied from a real agy 1.5.24 transcript_full.jsonl (paths shortened).
const LINES = [
  { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T12:40:40Z', content: '<USER_REQUEST>\nCreate b.txt, then run false\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x\n</ADDITIONAL_METADATA>' },
  { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T12:40:41Z', model: 'gemini-pro-orchestrator-argon', input_tokens: 100, cache_read_tokens: 20, output_tokens: 5, tool_calls: [{ name: 'write_file', args: { Content: 'hello', Path: '/tmp/b.txt' } }] },
  { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-04T12:40:42Z', content: 'Created At: 2026-12-04T14:40:41+02:00\nCompleted At: 2026-12-04T14:40:42+02:00\nCreated file.' },
  { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T12:40:55Z', model: 'gemini-pro-orchestrator-argon', tool_calls: [{ name: 'run_command', args: { CommandLine: 'false', toolSummary: 'Run false' } }] },
  { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-04T12:40:57Z', content: 'Created At: 2026-12-04T14:40:56+02:00\nCompleted At: 2026-12-04T14:40:57+02:00\nCommand exited with code 1.\n\nNo output from the command.' },
  { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T12:41:00Z', model: 'gemini-pro-orchestrator-argon', input_tokens: 300, cache_read_tokens: 50, content: 'finished' },
].map(o => JSON.stringify(o));

describe('antigravity on Windows', () => {
  it('adds a per-PTY --log-file only on win32 with a PTY id', () => {
    const win = buildAntigravitySpawnArgs('pty-1', 'win32');
    expect(win.slice(-2)[0]).toBe('--log-file');
    expect(win.slice(-1)[0]).toMatch(/overlord-pty-1\.log$/);
    expect(buildAntigravitySpawnArgs('pty-1', 'darwin')).not.toContain('--log-file');
    expect(buildAntigravitySpawnArgs(undefined, 'win32')).not.toContain('--log-file');
    expect(buildAntigravityResumeArgs(ID, 'pty-1', 'win32')).toContain('--log-file');
  });

  it('reads the conversation id from an agy log (first streamed wins)', () => {
    const OTHER = '8e01273b-26df-4f05-a19b-1c880a814abc';
    const log = [
      `I1210 21:53:00.564507       1 server.go:1373] Created conversation ${ID} (backend=BACKEND_TYPE_UNSPECIFIED)`,
      `I1210 21:53:00.566495       1 conversation_manager.go:1783] Streaming conversation ${ID}`,
      `I1210 21:53:09.000000       1 conversation_manager.go:1783] Streaming conversation ${OTHER}`,
    ].join('\n');
    expect(parseAgyLogConversationId(log)).toBe(ID);
    expect(parseAgyLogConversationId(log.split('\n')[0])).toBe(ID);
    expect(parseAgyLogConversationId('ListConversations returning 1 summaries')).toBeNull();
  });

  it('keeps the bare name off Windows', () => {
    expect(resolveAgyBin('darwin', { PATH: '/usr/local/bin' })).toBe('agy');
    expect(resolveAgyBin('win32', { PATH: '' })).toBe('agy');
  });
});

describe('antigravity launch args', () => {
  it('spawns Argon without approval prompts', () => {
    expect(buildAntigravitySpawnArgs()).toEqual(['--model', ANTIGRAVITY_DEFAULT_MODEL, '--dangerously-skip-permissions']);
  });
  it('resumes a known conversation by id, else the newest', () => {
    expect(buildAntigravityResumeArgs(ID).slice(0, 2)).toEqual(['--conversation', ID]);
    expect(buildAntigravityResumeArgs(undefined)[0]).toBe('--continue');
    expect(buildAntigravityResumeArgs('not-an-id; rm -rf')[0]).toBe('--continue');
    expect(buildAntigravityResumeCommand(ID)).toBe(`agy --conversation ${ID} --model ${ANTIGRAVITY_DEFAULT_MODEL} --dangerously-skip-permissions`);
  });
  it('reads the conversation id from the open presence lock', () => {
    const out = ['p123', 'f91', `n/Users/x/.gemini/antigravity-cli/presence/${ID}.lock`, 'f85', `n/Users/x/.gemini/antigravity-cli/conversations/${ID}.db`].join('\n');
    expect(parsePresenceLockIds(out)).toEqual([ID]);
    expect(parsePresenceLockIds('n/tmp/other.lock')).toEqual([]);
  });
  it('recognizes its transcript path', () => {
    expect(isAntigravityTranscriptPath(`/Users/x/.gemini/antigravity-cli/brain/${ID}/.system_generated/logs/transcript_full.jsonl`)).toBe(true);
    expect(isAntigravityTranscriptPath('/Users/x/.claude/projects/a/b.jsonl')).toBe(false);
  });
});

describe('antigravity transcript', () => {
  const steps = parseAntigravityLines([...LINES, '{"half-written']);

  it('strips agy\'s wrapper from your message', () => {
    expect(antigravityUserText('<USER_REQUEST>\nhi there\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>')).toBe('hi there');
  });

  it('builds the feed: your message, tools with results, the reply', () => {
    const { activityFeed, lastMessage, model, inputTokens } = antigravityFeed(steps, 100);
    expect(activityFeed.map(i => [i.kind, i.role ?? i.toolName, i.content])).toEqual([
      ['message', 'user', 'Create b.txt, then run false'],
      ['tool', 'Write', '/tmp/b.txt'],
      ['tool', 'Bash', 'false'],
      ['message', 'assistant', 'finished'],
    ]);
    expect(activityFeed[1].resultJson).toBe('Created file.');
    expect(activityFeed[1].durationMs).toBe(1000);
    expect(activityFeed[2].isError).toBe(true);
    expect(JSON.parse(activityFeed[2].inputJson!)).toEqual({ command: 'false', description: 'Run false' });
    expect(lastMessage).toBe('finished');
    expect(model).toBe('gemini-pro-orchestrator-argon');
    expect(inputTokens).toBe(350);
  });

  it('keeps only the newest messages when capped', () => {
    const { activityFeed } = antigravityFeed(steps, 1);
    expect(activityFeed.map(i => i.content)).toEqual(['finished']);
  });

  it('is working while a turn is open, waiting once the reply has no tool calls', () => {
    expect(antigravityState(steps, 1, 600)).toBe('waiting');
    expect(antigravityState(steps.slice(0, 1), 30, 600)).toBe('working');   // your message, agent thinking
    expect(antigravityState(steps.slice(0, 2), 30, 600)).toBe('working');   // tool call, no output yet
    expect(antigravityState(steps.slice(0, 3), 30, 600)).toBe('working');   // tool output, agent continues
    expect(antigravityState(steps.slice(0, 1), 900, 600)).toBe('waiting');  // dead turn
  });
});

describe('antigravity questions', () => {
  const ask = JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T14:00:15Z', thinking: 'Asking.', tool_calls: [{ name: 'ask_question', args: { questions: [
    { question: 'Which color?', options: ['red', 'green'], is_multi_select: false },
    { question: 'Which animals?', options: ['cat', 'dog'], is_multi_select: true },
  ] } }] });
  const answer = JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-04T14:00:23Z', content: 'Created At: 2026-12-04T16:00:23+02:00\nCompleted At: 2026-12-04T16:01:11+02:00\nDuration: 47s\nA1: green\nA2: dog' });
  const user = LINES[0];

  it('surfaces an unanswered ask_question as a pending agy question, waiting', () => {
    const steps = parseAntigravityLines([user, ask]);
    const set = antigravityPendingQuestion(steps);
    expect(set?.kind).toBe('agy');
    expect(set?.questions.map(q => [q.question, q.multiSelect, q.options.map(o => o.label)])).toEqual([
      ['Which color?', false, ['red', 'green', 'Write-in...']],
      ['Which animals?', true, ['cat', 'dog', 'Write-in...']],
    ]);
    expect(set?.questions[0].options[2]).toMatchObject({ builtin: true, freeText: true });
    expect(antigravityState(steps, 5, 600)).toBe('waiting');
  });

  it('clears once answered, and shows the question, thinking and answer in the feed', () => {
    const steps = parseAntigravityLines([user, ask, answer]);
    expect(antigravityPendingQuestion(steps)).toBeUndefined();
    expect(antigravityState(steps, 5, 600)).toBe('working');
    const feed = antigravityFeed(steps, 100).activityFeed;
    expect(feed.map(i => [i.kind, i.toolName ?? i.role, i.content])).toEqual([
      ['message', 'user', 'Create b.txt, then run false'],
      ['thinking', undefined, 'Asking.'],
      ['tool', 'Question', 'Which color? · Which animals?'],
    ]);
    expect(feed[2].resultJson).toContain('A1: green');
  });
});

describe('antigravity edits', () => {
  it('shows each edit_file replacement as an Edit row with a diff', () => {
    const call = JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T15:00:00Z', tool_calls: [{ name: 'edit_file', args: { Path: '/repo/a.py', Edits: [
      { Target: 'x = 1', Replacement: 'x = 2' },
      { Target: 'y = 1', Replacement: 'y = 3' },
    ] } }] });
    const out = JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-04T15:00:01Z', content: 'Created At: 2026-12-04T17:00:00+02:00\nCompleted At: 2026-12-04T17:00:01+02:00\nEdited file.' });
    const feed = antigravityFeed(parseAntigravityLines([LINES[0], call, out]), 100).activityFeed.filter(i => i.kind === 'tool');
    expect(feed.map(i => [i.toolName, i.content, i.oldString, i.newString])).toEqual([
      ['Edit', '/repo/a.py', 'x = 1', 'x = 2'],
      ['Edit', '/repo/a.py', 'y = 1', 'y = 3'],
    ]);
    expect(feed[1].resultJson).toBe('Edited file.');
    expect(JSON.parse(feed[0].inputJson!)).toEqual({ file_path: '/repo/a.py', old_string: 'x = 1', new_string: 'x = 2' });
  });
});
