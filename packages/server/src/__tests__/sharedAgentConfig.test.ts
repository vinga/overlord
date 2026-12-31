import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  withClaudeFallback, ensureCodexClaudeFallback, ensureUserSkillLinks, ensureAgyGlobalSkills,
  ensureFolderSharedConfig, withExcludeBlock, unlinkFolder, managedItems, isLinkTo,
  providerFromExecutable, isSharedAgentConfigEnabled, prepareFolderForProvider, resolveRepo, RULE_MARKER, sharedAgentStatus,
  skillProblem, skillIssues,
} from '../session/sharedAgentConfig.js';

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-shared-'));
  vi.stubEnv('HOME', tmp);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function repo(name = 'repo'): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, '.claude', 'skills', 'alpha'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: a\n---\n');
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Rules\n');
  execFileSync('git', ['init', '-q', dir]);
  return dir;
}

describe('withClaudeFallback', () => {
  it('adds the key above the first table when absent', () => {
    const out = withClaudeFallback('model = "x"\n[features]\na = 1\n')!;
    expect(out.startsWith('project_doc_fallback_filenames = ["CLAUDE.md"]')).toBe(true);
    expect(out).toContain('[features]\na = 1\n');
  });
  it('appends to an existing one-line array', () => {
    expect(withClaudeFallback('project_doc_fallback_filenames = ["GEMINI.md"]\n')).toBe('project_doc_fallback_filenames = ["GEMINI.md", "CLAUDE.md"]\n');
    expect(withClaudeFallback('project_doc_fallback_filenames = []\n')).toBe('project_doc_fallback_filenames = ["CLAUDE.md"]\n');
  });
  it('is idempotent', () => {
    const once = withClaudeFallback('')!;
    expect(withClaudeFallback(once)).toBe(once);
  });
  it('ignores a same-named key inside a table and refuses multi-line arrays', () => {
    expect(withClaudeFallback('[x]\nproject_doc_fallback_filenames = ["A"]\n')!.startsWith('project_doc_fallback_filenames = ["CLAUDE.md"]')).toBe(true);
    expect(withClaudeFallback('project_doc_fallback_filenames = [\n  "A",\n]\n')).toBeNull();
  });
});

describe('global steps', () => {
  it('skip when the agent is not installed', () => {
    expect(ensureCodexClaudeFallback()).toBe('no-codex');
    expect(ensureUserSkillLinks()).toBe('no-codex');
    expect(ensureAgyGlobalSkills()).toBe('no-antigravity');
  });
  it('codex: writes config.toml and links user skills, keeping foreign names', () => {
    fs.mkdirSync(path.join(tmp, '.codex'));
    fs.mkdirSync(path.join(tmp, '.claude', 'skills', 'one'), { recursive: true });
    fs.mkdirSync(path.join(tmp, '.claude', 'skills', 'two'), { recursive: true });
    fs.mkdirSync(path.join(tmp, '.agents', 'skills', 'two'), { recursive: true });
    expect(ensureCodexClaudeFallback()).toBe('written');
    expect(ensureCodexClaudeFallback()).toBe('unchanged');
    expect(ensureUserSkillLinks()).toBe('linked 1 new, 1 skipped (name taken)');
    expect(isLinkTo(path.join(tmp, '.agents', 'skills', 'one'), path.join(tmp, '.claude', 'skills', 'one'))).toBe(true);
    expect(ensureUserSkillLinks()).toBe('linked 0 new, 1 skipped (name taken)');
  });
  it('antigravity: merges skills.json entries once', () => {
    const dir = path.join(tmp, '.gemini', 'config');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills.json'), JSON.stringify({ entries: [{ path: '~/x' }], inherits: [] }));
    expect(ensureAgyGlobalSkills()).toBe('written');
    expect(ensureAgyGlobalSkills()).toBe('unchanged');
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'skills.json'), 'utf-8'));
    expect(cfg).toEqual({ entries: [{ path: '~/x' }, { path: '~/.claude/skills' }], inherits: [] });
  });
  it('antigravity: points symlinked skills at their real folder', () => {
    fs.mkdirSync(path.join(tmp, '.gemini', 'config'), { recursive: true });
    const real = path.join(tmp, 'templates', 'linked');
    fs.mkdirSync(real, { recursive: true });
    fs.writeFileSync(path.join(real, 'SKILL.md'), '---\nname: linked\ndescription: x\n---\n');
    fs.mkdirSync(path.join(tmp, '.claude', 'skills'), { recursive: true });
    fs.symlinkSync(real, path.join(tmp, '.claude', 'skills', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(ensureAgyGlobalSkills()).toBe('written');
    expect(ensureAgyGlobalSkills()).toBe('unchanged');
    const cfg = JSON.parse(fs.readFileSync(path.join(tmp, '.gemini', 'config', 'skills.json'), 'utf-8'));
    expect(cfg.entries).toHaveLength(2);
    expect(cfg.entries[1].include_only).toEqual(['linked']);
    expect(fs.realpathSync(cfg.entries[1].path)).toBe(fs.realpathSync(path.join(tmp, 'templates')));
  });
  it('antigravity: leaves invalid JSON alone', () => {
    const dir = path.join(tmp, '.gemini', 'config');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills.json'), '{oops');
    expect(ensureAgyGlobalSkills()).toMatch(/^skipped/);
    expect(fs.readFileSync(path.join(dir, 'skills.json'), 'utf-8')).toBe('{oops');
  });
});

describe('withExcludeBlock', () => {
  it('appends, replaces and removes the block', () => {
    const a = withExcludeBlock('*.log', ['/x']);
    expect(a).toBe('*.log\n# overlord:begin shared agent config\n/x\n# overlord:end\n');
    const b = withExcludeBlock(a, ['/x', '/y']);
    expect(b).toBe('*.log\n# overlord:begin shared agent config\n/x\n/y\n# overlord:end\n');
    expect(withExcludeBlock(b, [])).toBe('*.log\n');
  });
});

describe('resolveRepo', () => {
  it('finds what git finds: repo, subfolder, worktree, and no repo', () => {
    const dir = fs.realpathSync(repo());
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { stdio: 'pipe' });
    git('commit', '-q', '--allow-empty', '-m', 'x');
    const wt = path.join(path.dirname(dir), 'wt');
    git('worktree', 'add', '-q', '-b', 'side', wt);
    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub);
    const excludeFile = path.join(dir, '.git', 'info', 'exclude');
    expect(resolveRepo(dir)).toEqual({ root: dir, excludeFile });
    expect(resolveRepo(sub)).toEqual({ root: dir, excludeFile });
    expect(resolveRepo(wt)).toEqual({ root: wt, excludeFile });
    expect(resolveRepo(tmp)).toEqual({ root: path.resolve(tmp), excludeFile: null });
  });
});

describe('ensureFolderSharedConfig', () => {
  it('links skills, writes the rule, excludes both — git status stays clean', () => {
    const dir = repo();
    fs.mkdirSync(path.join(dir, 'sub'));
    const s = ensureFolderSharedConfig(path.join(dir, 'sub'));
    expect(fs.realpathSync(s.root)).toBe(fs.realpathSync(dir));
    expect(s.linked).toEqual(['.agents/skills', 'CLAUDE.md → .agents/rules']);
    expect(fs.existsSync(path.join(dir, '.agents', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
    const rule = fs.readFileSync(path.join(dir, '.agents', 'rules', 'overlord-claude.md'), 'utf-8');
    expect(rule).toContain('trigger: always_on');
    expect(rule).toContain('@[CLAUDE.md](../../CLAUDE.md)');
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: dir, encoding: 'utf-8' });
    expect(status).not.toContain('.agents');
    // Status reads from disk too.
    expect(sharedAgentStatus(dir).folders[0].linked).toEqual(s.linked);
    // Idempotent.
    expect(ensureFolderSharedConfig(dir).linked).toEqual(s.linked);
  });
  it('skips what is not Overlord\'s', () => {
    const dir = repo();
    fs.mkdirSync(path.join(dir, '.agents', 'skills'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# A\n');
    const s = ensureFolderSharedConfig(dir);
    expect(s.linked).toEqual([]);
    expect(s.skipped.map((x) => x.path)).toEqual(['.agents/skills', '.agents/rules/overlord-claude.md']);
    expect(fs.existsSync(path.join(dir, '.agents', 'rules'))).toBe(false);
  });
  it('keeps a hand-written rule file with the same name', () => {
    const dir = repo();
    fs.mkdirSync(path.join(dir, '.agents', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agents', 'rules', 'overlord-claude.md'), 'mine');
    ensureFolderSharedConfig(dir);
    expect(fs.readFileSync(path.join(dir, '.agents', 'rules', 'overlord-claude.md'), 'utf-8')).toBe('mine');
  });
  it('works outside git (no exclude file)', () => {
    const dir = path.join(tmp, 'plain');
    fs.mkdirSync(path.join(dir, '.claude', 'skills'), { recursive: true });
    expect(ensureFolderSharedConfig(dir).linked).toEqual(['.agents/skills']);
  });
});

describe('unlinkFolder', () => {
  it('dry run lists, real run removes only managed items and keeps the skills', () => {
    const dir = repo();
    ensureFolderSharedConfig(dir);
    const dry = unlinkFolder(dir, true);
    expect(dry.removed).toBe(false);
    expect(dry.items).toHaveLength(2);
    const real = unlinkFolder(dir, false);
    expect(real.removed).toBe(true);
    expect(managedItems(dir)).toEqual([]);
    expect(fs.existsSync(path.join(dir, '.claude', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf-8')).not.toContain('overlord:begin');
    expect(sharedAgentStatus(dir).folders).toEqual([]);
  });
});

describe('spawn gate', () => {
  it('maps executables and honours the toggle', () => {
    expect(providerFromExecutable('codex')).toBe('codex');
    expect(providerFromExecutable('C:\\Users\\x\\AppData\\Local\\agy\\bin\\agy.exe')).toBe('antigravity');
    expect(providerFromExecutable(undefined)).toBeUndefined();
    expect(providerFromExecutable('opencode')).toBeUndefined();
    expect(isSharedAgentConfigEnabled(undefined, {})).toBe(true);
    expect(isSharedAgentConfigEnabled(false, {})).toBe(false);
    expect(isSharedAgentConfigEnabled(true, { OVERLORD_SHARED_AGENT_CONFIG: '0' })).toBe(false);
  });
  it('does nothing for claude, disabled toggle, or other binaries', () => {
    const dir = repo();
    expect(prepareFolderForProvider(dir, undefined, true)).toBeUndefined();
    expect(prepareFolderForProvider(dir, 'agy', false)).toBeUndefined();
    expect(fs.existsSync(path.join(dir, '.agents'))).toBe(false);
    expect(prepareFolderForProvider(dir, 'agy', true)?.linked).toHaveLength(2);
    expect(fs.readFileSync(path.join(dir, '.agents', 'rules', 'overlord-claude.md'), 'utf-8')).toContain(RULE_MARKER);
  });
});

describe('skillProblem', () => {
  it('accepts valid frontmatter, quoted or block values', () => {
    expect(skillProblem('---\nname: a\ndescription: plain text, fine\n---\nbody')).toBeNull();
    expect(skillProblem('---\nname: a\ndescription: "Usage: /a x"\n---\n')).toBeNull();
    expect(skillProblem('---\nname: a\ndescription: >-\n  Usage: x\n---\n')).toBeNull();
  });
  it('flags what Codex / Antigravity reject', () => {
    expect(skillProblem('# Title\ntext')).toMatch(/no frontmatter/);
    expect(skillProblem('---\nname: a\n---\n')).toMatch(/no description/);
    expect(skillProblem('---\nname: a\ndescription: Do it. Usage: /a add <url>\n---\n')).toMatch(/quote it/);
  });
  it('lists issues per skill folder', () => {
    const dir = path.join(tmp, 'skills');
    fs.mkdirSync(path.join(dir, 'ok'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'bad'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ok', 'SKILL.md'), '---\nname: ok\ndescription: fine\n---\n');
    fs.writeFileSync(path.join(dir, 'bad', 'SKILL.md'), '# Bad\n');
    expect(skillIssues(dir).map((i) => path.basename(path.dirname(i.path)))).toEqual(['bad']);
  });
});
