import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  clearWorktreeCache, compactWorktreeEvents, isLinkedWorktreeOf, mergeWorktrees,
  toNativePath, worktreeEventsFromCommand, worktreePathFromToolResult,
} from '../worktrees.js';
import { gatherScanSegments } from '../../session/transcriptReader.js';
import { withOlderWorktrees } from '../../session/worktreeBackfill.js';
import { codexExecCommands } from '../../session/codexExecSummary.js';

const WIN = process.platform === 'win32';
const base = path.resolve(WIN ? 'C:/work/repo' : '/work/repo');
const at = (...p: string[]) => path.resolve(base, ...p);
const added = (cmd: string, cwd: string | undefined = base) =>
  worktreeEventsFromCommand(cmd, cwd).filter(e => e.added).map(e => e.path);
const used = (cmd: string) => worktreeEventsFromCommand(cmd, base).map(e => e.path);

describe('worktreeEventsFromCommand', () => {
  it('finds the created folder in every spelling', () => {
    expect(added('git worktree add ../wt')).toEqual([at('../wt')]);
    expect(added('git worktree add -q -b feat/x ../wt origin/main 2>&1 | tail -1')).toEqual([at('../wt')]);
    expect(added('git worktree add ../wt -b feat/x')).toEqual([at('../wt')]);
    expect(added('git worktree add --detach \\\n  "../my wt" HEAD')).toEqual([at('../my wt')]);
    expect(added('cd sub && git worktree add ../../wt')).toEqual([at('../wt')]);
    expect(added('git -C ../other worktree add wt')).toEqual([at('../other/wt')]);
    expect(added('WT=../wt; git worktree add "$WT" main')).toEqual([at('../wt')]);
    expect(added('git worktree add "$(pwd)/../wt"')).toEqual([at('../wt')]);
  });

  it('ignores other subcommands, quoted text, heredocs and unknown variables', () => {
    expect(added('git worktree list; git worktree remove ../wt')).toEqual([]);
    expect(added('git commit -m "git worktree add ../wt"')).toEqual([]);
    expect(added("cat > f <<'EOF'\ngit worktree add ../wt\nEOF\necho done")).toEqual([]);
    expect(added('git worktree add "$NOPE"')).toEqual([]);
    expect(added('git worktree add ../wt', '')).toEqual([]);
  });

  it('tracks the folders worked in', () => {
    expect(used('cd ../wt/web && npm test')).toEqual([at('../wt/web')]);
    expect(used('git -C ../wt status')).toEqual([at('../wt')]);
    expect(used('ls -la')).toEqual([]);
  });

  it.runIf(WIN)('reads Git Bash and PowerShell paths', () => {
    expect(added('git worktree add /c/work/wt')).toEqual(['C:\\work\\wt']);
    expect(added('$w = "C:\\work\\wt"; git worktree add $w')).toEqual(['C:\\work\\wt']);
    expect(used('Set-Location C:\\work\\wt; dir')).toEqual(['C:\\work\\wt']);
    expect(toNativePath('/d', null)).toBe('D:\\');
  });
});

describe('transcript scan', () => {
  const call = (id: string, input: object, name = 'Bash', extra = {}) =>
    JSON.stringify({ type: 'assistant', cwd: base, ...extra, message: { content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id: string, content: string) =>
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
  const addedIn = (lines: string[]) => gatherScanSegments(lines).worktrees.filter(e => e.added).map(e => e.path);
  const add = { command: 'git worktree add ../wt' };

  it('counts an add once its result is in, unless git refused it', () => {
    expect(addedIn([call('1', add)])).toEqual([]);
    expect(addedIn([call('1', add), result('1', 'HEAD is now at abc')])).toEqual([at('../wt')]);
    expect(addedIn([call('1', add), result('1', "fatal: '../wt' already exists")])).toEqual([]);
    expect(addedIn([call('1', add, 'Bash', { isSidechain: true }), result('1', 'ok')])).toEqual([]);
  });

  it('reads EnterWorktree results', () => {
    const wt = at('.claude/worktrees/x');
    expect(worktreePathFromToolResult(`Created worktree at ${wt} on branch worktree-x. The session is now…`)).toBe(wt);
    expect(addedIn([call('1', { name: 'x' }, 'EnterWorktree'), result('1', `Entered worktree at ${wt}.`)])).toEqual([wt]);
  });

  it('reads both Codex call shapes', () => {
    const item = (payload: object) => JSON.stringify({ type: 'response_item', payload });
    const ctx = JSON.stringify({ type: 'turn_context', payload: { cwd: base } });
    expect(addedIn([
      ctx,
      item({ type: 'function_call', call_id: 'a', arguments: JSON.stringify({ command: ['bash', '-lc', 'git worktree add ../a'] }) }),
      item({ type: 'function_call_output', call_id: 'a', output: 'ok' }),
      item({ type: 'custom_tool_call', call_id: 'b', name: 'exec', input: 'await eval(load("r"))(`git worktree add ../b -b x`)' }),
      item({ type: 'custom_tool_call_output', call_id: 'b', output: [{ type: 'input_text', text: 'ok' }] }),
    ])).toEqual([at('../a'), at('../b')]);
    expect(codexExecCommands('tools.exec_command({cmd:"dir",workdir:"D:\\\\wt"})')).toEqual([{ command: "cd 'D:\\wt'" }]);
  });
});

describe('mergeWorktrees', () => {
  const [a, b] = [at('../a'), at('../b')];
  const yes = () => true;

  it('adds confirmed paths only and keeps the last used one last', () => {
    expect(mergeWorktrees(undefined, [{ path: a, added: true }], () => false)).toBeUndefined();
    const both = mergeWorktrees(undefined, [{ path: a, added: true }, { path: b, added: true }], yes);
    expect(both).toEqual([a, b]);
    const events = [{ path: path.join(a, 'src', 'x.ts') }, { path: base }];
    expect(mergeWorktrees(both, events, yes)).toEqual([b, a]);
    // Every poll re-reads the same window.
    expect(mergeWorktrees([b, a], events, yes)).toEqual([b, a]);
  });

  it('does not take a sibling with the same prefix for the worktree', () => {
    expect(mergeWorktrees([a, b], [{ path: `${a}-other` }], yes)).toEqual([a, b]);
  });

  it('keeps an old add when compacting many uses', () => {
    const uses = Array.from({ length: 200 }, (_, i) => ({ path: at(`d${i}`) }));
    const out = compactWorktreeEvents([{ path: a, added: true }, ...uses]);
    expect(out[0]).toEqual({ path: a, added: true });
    expect(out.length).toBeLessThan(100);
  });
});

describe('isLinkedWorktreeOf', () => {
  let tmp = '';
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' });
  beforeAll(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-wt-')));
    for (const r of ['repo', 'other']) {
      fs.mkdirSync(path.join(tmp, r));
      git(path.join(tmp, r), 'init', '-q');
      git(path.join(tmp, r), 'commit', '-q', '--allow-empty', '-m', 'x');
    }
    git(path.join(tmp, 'repo'), 'worktree', 'add', '-q', '-b', 'feat', path.join(tmp, 'wt'));
    fs.mkdirSync(path.join(tmp, 'wt', 'sub'));
    fs.mkdirSync(path.join(tmp, 'repo', 'sub'));
  }, 30_000);
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('accepts only the root of a worktree of the same repo, while it exists', () => {
    const p = (...s: string[]) => path.join(tmp, ...s);
    expect(isLinkedWorktreeOf(p('wt'), p('repo'))).toBe(true);
    expect(isLinkedWorktreeOf(p('wt'), p('repo', 'sub'))).toBe(true);
    expect(isLinkedWorktreeOf(p('wt', 'sub'), p('repo'))).toBe(false);
    expect(isLinkedWorktreeOf(p('repo'), p('repo'))).toBe(false);
    expect(isLinkedWorktreeOf(p('wt'), p('other'))).toBe(false);
    expect(isLinkedWorktreeOf(p('nope'), p('repo'))).toBe(false);

    // Working in it: the older part of the transcript tells whether the session made it.
    const line = (id: string, command: string) =>
      JSON.stringify({ type: 'assistant', cwd: p('repo'), message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
    const done = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: '1', content: 'HEAD is now at abc' }] } });
    fs.writeFileSync(p('made.jsonl'), [line('1', 'git worktree add ../wt -b feat'), done, line('2', 'ls')].join('\n'));
    fs.writeFileSync(p('visited.jsonl'), line('1', 'git -C ../wt worktree list'));
    const tail = [{ path: p('wt', 'sub') }];
    expect(withOlderWorktrees(tail, undefined, p('made.jsonl'), p('repo'))).toEqual([{ path: p('wt'), added: true }, ...tail]);
    expect(withOlderWorktrees(tail, undefined, p('visited.jsonl'), p('repo'))).toBe(tail);
    expect(withOlderWorktrees(tail, [p('wt')], p('made.jsonl'), p('repo'))).toBe(tail);

    git(p('repo'), 'worktree', 'remove', '--force', p('wt'));
    clearWorktreeCache();
    expect(isLinkedWorktreeOf(p('wt'), p('repo'))).toBe(false);
  });
});
