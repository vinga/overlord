import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { appendMemoryIndex, encodeProjectSlug, projectMemoryDir } from '../brain/brainContext.js';
import { isSkillOrAgentFilePath, planBrainNewFile, slugifyBrainName } from '../api/apiRoutes.js';

describe('encodeProjectSlug', () => {
  it('matches Claude Code on Windows paths', () => {
    expect(encodeProjectSlug('C:\\projekty\\overlord')).toBe('C--projekty-overlord');
    expect(encodeProjectSlug('C:\\Users\\kamil\\.claude\\overlord\\query-worker')).toBe('C--Users-kamil--claude-overlord-query-worker');
  });
  it('matches Claude Code on posix paths', () => {
    expect(encodeProjectSlug('/Users/x/my.repo')).toBe('-Users-x-my-repo');
  });
});

describe('projectMemoryDir', () => {
  let home: string;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-home-')); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  it('uses the Claude encoding when nothing exists yet', () => {
    expect(projectMemoryDir('/Users/x/my.repo', home)).toBe(path.join(home, '.claude', 'projects', '-Users-x-my-repo', 'memory'));
  });
  it('falls back to the legacy slash-only directory when only it exists', () => {
    const legacy = path.join(home, '.claude', 'projects', '-Users-x-my.repo', 'memory');
    fs.mkdirSync(legacy, { recursive: true });
    expect(projectMemoryDir('/Users/x/my.repo', home)).toBe(legacy);
  });
});

describe('appendMemoryIndex', () => {
  it('starts a fresh index', () => {
    expect(appendMemoryIndex(null, '- [A](a.md) — x')).toBe('# Memory Index\n\n- [A](a.md) — x\n');
  });
  it('appends after a trailing newline without a blank gap', () => {
    expect(appendMemoryIndex('# Memory Index\n\n- [A](a.md) — x\n', '- [B](b.md) — y'))
      .toBe('# Memory Index\n\n- [A](a.md) — x\n- [B](b.md) — y\n');
  });
  it('adds the missing newline first', () => {
    expect(appendMemoryIndex('# I\n- [A](a.md)', '- [B](b.md)')).toBe('# I\n- [A](a.md)\n- [B](b.md)\n');
  });
});

describe('slugifyBrainName', () => {
  it('kebab-cases and strips diacritics', () => {
    expect(slugifyBrainName('Zażółć Gęślą  Jaźń!')).toBe('zazolc-gesla-jazn');
  });
  it('returns empty for unusable input', () => {
    expect(slugifyBrainName('../..')).toBe('');
    expect(slugifyBrainName('   ')).toBe('');
  });
  it('never produces a separator', () => {
    expect(slugifyBrainName('a/b\\c')).toBe('a-b-c');
  });
});

describe('isSkillOrAgentFilePath', () => {
  const cwd = path.resolve(os.tmpdir(), 'repo');
  const home = os.homedir();
  it('accepts project and user skills', () => {
    expect(isSkillOrAgentFilePath(path.join(cwd, '.claude', 'skills', 'x', 'SKILL.md'), cwd)).toBe(true);
    expect(isSkillOrAgentFilePath(path.join(home, '.claude', 'skills', 'x', 'SKILL.md'), cwd)).toBe(true);
  });
  it('accepts agents, flat or one folder deep', () => {
    expect(isSkillOrAgentFilePath(path.join(cwd, '.claude', 'agents', 'rev.md'), cwd)).toBe(true);
    expect(isSkillOrAgentFilePath(path.join(home, '.claude', 'agents', 'rev', 'AGENT.md'), cwd)).toBe(true);
  });
  it('rejects other files', () => {
    expect(isSkillOrAgentFilePath(path.join(cwd, '.claude', 'skills', 'x', 'helper.md'), cwd)).toBe(false);
    expect(isSkillOrAgentFilePath(path.join(cwd, '.claude', 'skills', 'SKILL.md'), cwd)).toBe(false);
    expect(isSkillOrAgentFilePath(path.join(cwd, '.claude', 'settings.json'), cwd)).toBe(false);
    expect(isSkillOrAgentFilePath(path.join(cwd, '.claude', 'agents', '..', 'x.md'), cwd)).toBe(false);
    expect(isSkillOrAgentFilePath(path.join(cwd, 'README.md'), cwd)).toBe(false);
  });
});

describe('planBrainNewFile', () => {
  const cwd = path.resolve(os.tmpdir(), 'repo');
  const home = path.resolve(os.tmpdir(), 'home');
  const memoryDir = path.join(home, '.claude', 'projects', 'p', 'memory');

  it('places a project skill and slugs its name', () => {
    const p = planBrainNewFile({ cwd, home, memoryDir, kind: 'skill', name: 'Deploy Prod', description: 'Ship it: now' });
    expect('path' in p && p.path).toBe(path.join(cwd, '.claude', 'skills', 'deploy-prod', 'SKILL.md'));
    expect('content' in p && p.content).toContain('name: deploy-prod\ndescription: "Ship it: now"');
  });
  it('places a user agent', () => {
    const p = planBrainNewFile({ cwd, home, memoryDir, kind: 'agent', scope: 'user', name: 'reviewer' });
    expect('path' in p && p.path).toBe(path.join(home, '.claude', 'agents', 'reviewer.md'));
  });
  it('builds a memory note with its index line', () => {
    const p = planBrainNewFile({ cwd, home, memoryDir, kind: 'memory', name: 'Think first', description: 'trace before coding', memoryType: 'feedback' });
    if ('error' in p) throw new Error(p.error);
    expect(p.path).toBe(path.join(memoryDir, 'feedback_think-first.md'.replace(/-/g, '_')));
    expect(p.content).toContain('metadata:\n  type: feedback');
    expect(p.indexLine).toBe('- [Think first](feedback_think_first.md) — trace before coding');
  });
  it('defaults an unknown memory type to project', () => {
    const p = planBrainNewFile({ cwd, home, memoryDir, kind: 'memory', name: 'x', memoryType: 'bogus' });
    expect('path' in p && path.basename(p.path)).toBe('project_x.md');
  });
  it('rejects an empty name', () => {
    expect(planBrainNewFile({ cwd, home, memoryDir, kind: 'skill', name: '../' })).toEqual({ error: 'name required' });
  });
  it('puts identity at the room cwd', () => {
    const p = planBrainNewFile({ cwd, home, memoryDir, kind: 'identity' });
    expect('path' in p && p.path).toBe(path.join(cwd, 'CLAUDE.md'));
  });
});
