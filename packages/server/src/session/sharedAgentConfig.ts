import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Shared agent config: CLAUDE.md and .claude/skills stay the single source of
 * truth, and Overlord makes Codex and Antigravity read them too — with no
 * clicks and nothing showing up in `git status`.
 *
 *  - Global, once at boot (each step only when that agent is installed):
 *      ~/.codex/config.toml   project_doc_fallback_filenames gains "CLAUDE.md"
 *      ~/.agents/skills/<n>   junction → ~/.claude/skills/<n> (Codex user skills)
 *      ~/.gemini/config/skills.json  entry "~/.claude/skills" (Antigravity)
 *  - Per folder, before Overlord spawns a Codex or Antigravity PTY there:
 *      <root>/.agents/skills  junction → <root>/.claude/skills (both read it)
 *      <root>/.agents/rules/overlord-claude.md  always-on rule that includes
 *        CLAUDE.md (Antigravity; Codex reads CLAUDE.md via the fallback above)
 *      both listed in the repo's .git/info/exclude (local, never committed)
 *
 * Never edits or removes a file Overlord did not create: anything already in
 * place that is not ours is reported as skipped. Removal is manual
 * (`ovr agents unlink`). See docs/architecture.md#shared-agent-config.
 */

export type SharedAgentProvider = 'codex' | 'antigravity';

export interface Skip { path: string; reason: string }

export interface FolderStatus {
  root: string;
  /** Items Overlord created or found already in place as its own. */
  linked: string[];
  skipped: Skip[];
  at: number;
}

export interface GlobalStatus {
  codexFallback: string;
  codexSkills: string;
  agySkills: string;
  at: number;
}

export const RULE_MARKER = '<!-- overlord:managed shared-rules -->';
const RULE_REL = path.join('.agents', 'rules', 'overlord-claude.md');
const SKILLS_REL = path.join('.agents', 'skills');
const EXCLUDE_BEGIN = '# overlord:begin shared agent config';
const EXCLUDE_END = '# overlord:end';
const AGY_SKILLS_ENTRY = '~/.claude/skills';

function home(): string {
  return process.env.HOME ?? os.homedir();
}

// ── Toggle ───────────────────────────────────────────────────────────

/** `OVERLORD_SHARED_AGENT_CONFIG=0|false` forces off; otherwise the setting (absent ⇒ on). */
export function isSharedAgentConfigEnabled(setting: boolean | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.OVERLORD_SHARED_AGENT_CONFIG?.trim().toLowerCase();
  if (v === '0' || v === 'false') return false;
  return setting !== false;
}

/** Which managed provider an executable is, from its basename. */
export function providerFromExecutable(executable: string | undefined): SharedAgentProvider | undefined {
  if (!executable) return undefined;
  // win32.basename splits on both `/` and `\`, so a Windows path reads right on any host.
  const base = path.win32.basename(executable).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
  if (base === 'codex') return 'codex';
  if (base === 'agy') return 'antigravity';
  return undefined;
}

// ── Filesystem helpers ───────────────────────────────────────────────

function lstatOrNull(p: string): fs.Stats | null {
  try { return fs.lstatSync(p); } catch { return null; }
}

function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function sameRealPath(a: string, b: string): boolean {
  try { return fs.realpathSync(a).toLowerCase() === fs.realpathSync(b).toLowerCase(); } catch { return false; }
}

/** True when `link` is a symlink/junction that resolves to `target`. */
export function isLinkTo(link: string, target: string): boolean {
  const st = lstatOrNull(link);
  return !!st && st.isSymbolicLink() && sameRealPath(link, target);
}

/** Directory link: a junction on Windows (no admin rights needed), a dir symlink elsewhere. */
function linkDir(target: string, link: string): void {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(path.resolve(target), link, process.platform === 'win32' ? 'junction' : 'dir');
}

function atomicWrite(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

// ── Global (boot) ────────────────────────────────────────────────────

/**
 * Add "CLAUDE.md" to Codex's top-level `project_doc_fallback_filenames`.
 * Pure: returns the new text, the same text when nothing changes, or null
 * when the key exists in a shape we do not rewrite (multi-line array).
 */
export function withClaudeFallback(toml: string): string | null {
  const firstTable = toml.search(/^\s*\[/m);
  const head = firstTable === -1 ? toml : toml.slice(0, firstTable);
  const rest = firstTable === -1 ? '' : toml.slice(firstTable);
  const keyLine = /^(\s*project_doc_fallback_filenames\s*=\s*)(.*)$/m;
  const m = head.match(keyLine);
  if (!m) {
    const line = 'project_doc_fallback_filenames = ["CLAUDE.md"] # added by Overlord: shared agent config\n';
    return line + toml;
  }
  const arr = m[2].match(/^\[(.*)\](\s*(#.*)?)$/);
  if (!arr) return null;
  if (/["']CLAUDE\.md["']/.test(arr[1])) return toml;
  const items = arr[1].trim().replace(/,\s*$/, '');
  const next = `${m[1]}[${items ? `${items}, ` : ''}"CLAUDE.md"]${arr[2] ?? ''}`;
  return head.replace(keyLine, next) + rest;
}

export function ensureCodexClaudeFallback(codexDir = path.join(home(), '.codex')): string {
  if (!isDir(codexDir)) return 'no-codex';
  const file = path.join(codexDir, 'config.toml');
  let text = '';
  try { text = fs.readFileSync(file, 'utf-8'); } catch { /* new file */ }
  const next = withClaudeFallback(text);
  if (next === null) return 'skipped: project_doc_fallback_filenames is not a one-line array';
  if (next === text) return 'unchanged';
  atomicWrite(file, next);
  return 'written';
}

/** Link each ~/.claude/skills/<name> into ~/.agents/skills, which Codex reads. */
export function ensureUserSkillLinks(
  codexDir = path.join(home(), '.codex'),
  claudeSkills = path.join(home(), '.claude', 'skills'),
  agentsSkills = path.join(home(), '.agents', 'skills'),
): string {
  if (!isDir(codexDir)) return 'no-codex';
  if (!isDir(claudeSkills)) return 'no-claude-skills';
  let made = 0;
  let foreign = 0;
  for (const name of fs.readdirSync(claudeSkills)) {
    if (name.startsWith('.')) continue;
    const src = path.join(claudeSkills, name);
    if (!isDir(src)) continue;
    const dst = path.join(agentsSkills, name);
    if (!lstatOrNull(dst)) { linkDir(src, dst); made++; }
    else if (!isLinkTo(dst, src)) foreign++;
  }
  return `linked ${made} new${foreign ? `, ${foreign} skipped (name taken)` : ''}`;
}

/** Register ~/.claude/skills in Antigravity's global skills.json. */
/**
 * Agy skips a skill folder that is itself a symlink/junction, so for each
 * symlinked ~/.claude/skills/<n> the entry points at the real parent folder,
 * narrowed with include_only to the linked names.
 */
export function symlinkedSkillEntries(claudeSkills: string): Array<{ path: string; include_only: string[] }> {
  if (!isDir(claudeSkills)) return [];
  const byParent = new Map<string, Set<string>>();
  for (const name of fs.readdirSync(claudeSkills)) {
    const link = path.join(claudeSkills, name);
    if (!lstatOrNull(link)?.isSymbolicLink() || !isDir(link)) continue;
    let real: string;
    try { real = fs.realpathSync(link); } catch { continue; }
    if (!fs.existsSync(path.join(real, 'SKILL.md'))) continue;
    const parent = path.dirname(real).replace(/\\/g, '/');
    if (!byParent.has(parent)) byParent.set(parent, new Set());
    byParent.get(parent)!.add(path.basename(real));
  }
  return [...byParent].map(([p, names]) => ({ path: p, include_only: [...names].sort() }));
}

type AgyEntry = { path?: string; include_only?: string[]; [k: string]: unknown };

export function ensureAgyGlobalSkills(agyConfigDir = path.join(home(), '.gemini', 'config')): string {
  if (!isDir(agyConfigDir)) return 'no-antigravity';
  const file = path.join(agyConfigDir, 'skills.json');
  let cfg: { entries?: AgyEntry[]; [k: string]: unknown } = {};
  if (fs.existsSync(file)) {
    try { cfg = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return 'skipped: skills.json is not valid JSON'; }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return 'skipped: skills.json is not an object';
  }
  const before = JSON.stringify(cfg);
  const entries: AgyEntry[] = Array.isArray(cfg.entries) ? cfg.entries.map((e) => ({ ...e })) : [];
  const abs = path.join(home(), '.claude', 'skills');
  const same = (e: AgyEntry, p: string): boolean => {
    if (!e?.path) return false;
    const resolve = (x: string) => path.resolve(x.replace(/^~(?=[\\/])/, home())).toLowerCase();
    return resolve(e.path) === resolve(p);
  };
  if (!entries.some((e) => e?.path === AGY_SKILLS_ENTRY || same(e, abs))) entries.push({ path: AGY_SKILLS_ENTRY });
  for (const want of symlinkedSkillEntries(abs)) {
    const have = entries.find((e) => same(e, want.path));
    if (!have) entries.push(want);
    // An entry without include_only already loads the whole folder.
    else if (Array.isArray(have.include_only)) have.include_only = [...new Set([...have.include_only, ...want.include_only])].sort();
  }
  cfg.entries = entries;
  if (JSON.stringify(cfg) === before) return 'unchanged';
  atomicWrite(file, `${JSON.stringify(cfg, null, 2)}\n`);
  return 'written';
}

let globalStatus: GlobalStatus | null = null;

export function ensureGlobalSharedConfig(): GlobalStatus {
  const step = (fn: () => string): string => {
    try { return fn(); } catch (err) { return `error: ${(err as Error).message}`; }
  };
  globalStatus = {
    codexFallback: step(() => ensureCodexClaudeFallback()),
    codexSkills: step(() => ensureUserSkillLinks()),
    agySkills: step(() => ensureAgyGlobalSkills()),
    at: Date.now(),
  };
  return globalStatus;
}

// ── Per folder (spawn) ───────────────────────────────────────────────

export function ruleFileContent(): string {
  // `trigger: always_on` is required: without it agy treats a .agents/rules
  // file as on-demand and never inlines it. The include path is relative to
  // this file (absolute paths are not expanded).
  return `---\ntrigger: always_on\ndescription: Project rules from CLAUDE.md, shared by Overlord\n---\n${RULE_MARKER}\n@[CLAUDE.md](../../CLAUDE.md)\n`;
}

/** Replace (or append) Overlord's block in a .git/info/exclude text. */
export function withExcludeBlock(existing: string, lines: string[]): string {
  const start = existing.indexOf(EXCLUDE_BEGIN);
  const end = existing.indexOf(EXCLUDE_END, start === -1 ? 0 : start);
  const block = lines.length ? `${EXCLUDE_BEGIN}\n${lines.join('\n')}\n${EXCLUDE_END}` : '';
  if (start !== -1 && end !== -1) {
    const after = existing.slice(end + EXCLUDE_END.length).replace(/^\r?\n/, '');
    const before = existing.slice(0, start);
    return block ? `${before}${block}\n${after}` : `${before}${after}`;
  }
  if (!block) return existing;
  const sep = existing === '' || existing.endsWith('\n') ? '' : '\n';
  return `${existing}${sep}${block}\n`;
}

/** Repo root and absolute info/exclude path; outside git, the folder itself and no exclude. */
export function resolveRepo(cwd: string): { root: string; excludeFile: string | null } {
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel', '--git-path', 'info/exclude'], {
      cwd, encoding: 'utf-8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    }).trim().split(/\r?\n/);
    if (out.length >= 2 && out[0]) {
      return { root: path.resolve(out[0]), excludeFile: path.resolve(cwd, out[1]) };
    }
  } catch { /* not a repo, or git missing */ }
  return { root: path.resolve(cwd), excludeFile: null };
}

const folderStatus = new Map<string, FolderStatus>();

export function ensureFolderSharedConfig(cwd: string): FolderStatus {
  const { root, excludeFile } = resolveRepo(cwd);
  const linked: string[] = [];
  const skipped: Skip[] = [];
  const managed: string[] = [];

  // Skills: one junction serves Codex and Antigravity.
  const srcSkills = path.join(root, '.claude', 'skills');
  const dstSkills = path.join(root, SKILLS_REL);
  if (isDir(srcSkills)) {
    if (!lstatOrNull(dstSkills)) { linkDir(srcSkills, dstSkills); linked.push('.agents/skills'); managed.push('/.agents/skills'); }
    else if (isLinkTo(dstSkills, srcSkills)) { linked.push('.agents/skills'); managed.push('/.agents/skills'); }
    else skipped.push({ path: '.agents/skills', reason: 'already exists (not Overlord\'s)' });
  }

  // Rules: Antigravity has no CLAUDE.md fallback, so an always-on rule includes it.
  const claudeMd = path.join(root, 'CLAUDE.md');
  const rule = path.join(root, RULE_REL);
  if (fs.existsSync(claudeMd)) {
    if (fs.existsSync(path.join(root, 'AGENTS.md'))) {
      skipped.push({ path: '.agents/rules/overlord-claude.md', reason: 'AGENTS.md exists — agents read that' });
    } else {
      let current: string | null = null;
      try { current = fs.readFileSync(rule, 'utf-8'); } catch { /* absent */ }
      if (current !== null && !current.includes(RULE_MARKER)) {
        skipped.push({ path: '.agents/rules/overlord-claude.md', reason: 'already exists (not Overlord\'s)' });
      } else {
        if (current !== ruleFileContent()) atomicWrite(rule, ruleFileContent());
        linked.push('CLAUDE.md → .agents/rules');
        managed.push('/.agents/rules/overlord-claude.md');
      }
    }
  }

  if (excludeFile && managed.length) {
    let text = '';
    try { text = fs.readFileSync(excludeFile, 'utf-8'); } catch { /* new */ }
    const next = withExcludeBlock(text, managed);
    if (next !== text) atomicWrite(excludeFile, next);
  }

  const status: FolderStatus = { root, linked, skipped, at: Date.now() };
  folderStatus.set(root.toLowerCase(), status);
  return status;
}

/** Spawn hook: best-effort, never throws, never blocks a spawn on failure. */
export function prepareFolderForProvider(cwd: string, executable: string | undefined, enabled: boolean): FolderStatus | undefined {
  if (!enabled || !providerFromExecutable(executable)) return undefined;
  try {
    const status = ensureFolderSharedConfig(cwd);
    if (status.linked.length || status.skipped.length) {
      console.log(`[shared-agent-config] ${status.root}: linked [${status.linked.join(', ')}]${status.skipped.length ? `, skipped [${status.skipped.map((s) => `${s.path}: ${s.reason}`).join('; ')}]` : ''}`);
    }
    return status;
  } catch (err) {
    console.warn('[shared-agent-config] folder step failed:', (err as Error).message);
    return undefined;
  }
}

// ── Skill check ──────────────────────────────────────────────────────

/**
 * Why Codex / Antigravity would not load a SKILL.md that Claude accepts.
 * Claude falls back to the folder name and tolerates loose YAML; the others
 * need a frontmatter block with `name` and `description` that parses — an
 * unquoted value holding ": " (e.g. "Usage: /x") drops the whole skill.
 */
export function skillProblem(text: string): string | null {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return 'no frontmatter (name, description)';
  const end = lines.indexOf('---', 1);
  if (end === -1) return 'frontmatter not closed with ---';
  const fields = new Map<string, string>();
  for (const line of lines.slice(1, end)) {
    const m = line.match(/^([A-Za-z_][\w-]*):\s?(.*)$/);
    if (m) fields.set(m[1], m[2].trim());
  }
  for (const key of ['name', 'description']) {
    if (!fields.has(key)) return `frontmatter has no ${key}`;
    const v = fields.get(key)!;
    const plain = v !== '' && !/^["'|>]/.test(v);
    if (plain && (/:\s/.test(v) || /\s#/.test(v))) return `${key} is not valid YAML — quote it`;
  }
  return null;
}

/** Skills in `dir` (one level deep) that other agents would not load. */
export function skillIssues(dir: string): Skip[] {
  if (!isDir(dir)) return [];
  const out: Skip[] = [];
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name, 'SKILL.md');
    let text: string;
    try { text = fs.readFileSync(file, 'utf-8'); } catch { continue; }
    const problem = skillProblem(text);
    if (problem) out.push({ path: file, reason: problem });
  }
  return out;
}

// ── Status & manual unlink ───────────────────────────────────────────

export function sharedAgentStatus(cwd?: string): { global: GlobalStatus | null; folders: FolderStatus[]; skillIssues: Skip[] } {
  const userIssues = skillIssues(path.join(home(), '.claude', 'skills'));
  if (cwd) {
    const { root } = resolveRepo(cwd);
    const s = folderStatus.get(root.toLowerCase()) ?? inspectFolder(root);
    return { global: globalStatus, folders: s ? [s] : [], skillIssues: [...skillIssues(path.join(root, '.claude', 'skills')), ...userIssues] };
  }
  return { global: globalStatus, folders: [...folderStatus.values()], skillIssues: userIssues };
}

/** Read-only status from disk (after a restart, before the next spawn). */
function inspectFolder(root: string): FolderStatus | undefined {
  const linked: string[] = [];
  if (isLinkTo(path.join(root, SKILLS_REL), path.join(root, '.claude', 'skills'))) linked.push('.agents/skills');
  try { if (fs.readFileSync(path.join(root, RULE_REL), 'utf-8').includes(RULE_MARKER)) linked.push('CLAUDE.md → .agents/rules'); } catch { /* absent */ }
  return linked.length ? { root, linked, skipped: [], at: 0 } : undefined;
}

/**
 * Items Overlord created in a folder and could remove: only verified-managed
 * ones (junction pointing at .claude/skills, rule file carrying the marker).
 */
export function managedItems(root: string): string[] {
  const out: string[] = [];
  const skills = path.join(root, SKILLS_REL);
  if (isLinkTo(skills, path.join(root, '.claude', 'skills'))) out.push(skills);
  const rule = path.join(root, RULE_REL);
  try { if (fs.readFileSync(rule, 'utf-8').includes(RULE_MARKER)) out.push(rule); } catch { /* absent */ }
  return out;
}

/** Remove managed items in one folder (dryRun: list only). Never touches global files. */
export function unlinkFolder(cwd: string, dryRun: boolean): { root: string; items: string[]; removed: boolean } {
  const { root, excludeFile } = resolveRepo(cwd);
  const items = managedItems(root);
  if (dryRun || items.length === 0) return { root, items, removed: false };
  for (const item of items) {
    // On a junction/symlink, unlink removes the link itself, never the target's contents.
    fs.unlinkSync(item);
  }
  if (excludeFile) {
    try {
      const text = fs.readFileSync(excludeFile, 'utf-8');
      const next = withExcludeBlock(text, []);
      if (next !== text) atomicWrite(excludeFile, next);
    } catch { /* no exclude file */ }
  }
  folderStatus.delete(root.toLowerCase());
  return { root, items, removed: true };
}
