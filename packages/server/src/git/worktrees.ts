import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Which git worktrees a session created. The agent's process stays in the room
 * folder and reaches a worktree with `cd ../repo-x && …`, so the only trace is
 * the commands in its transcript. Every path is then confirmed on disk — plain
 * file reads, no git process.
 */

/** One transcript hint, oldest first: a worktree created (`added`) or a path worked in. */
export interface WorktreeEvent { path: string; added?: boolean }

export const SESSION_WORKTREES_MAX = 10;
const USE_EVENTS_MAX = 80;
const DISK_CACHE_MS = 5_000;
/** Every snapshot asks for the main folder of every session, closed ones too. */
const MAIN_FOLDER_CACHE_MS = 30_000;
const WIN = process.platform === 'win32';

const keyOf = (p: string) => (WIN ? p.toLowerCase() : p);
export const sameWorktreePath = (a: string, b: string) => keyOf(path.resolve(a)) === keyOf(path.resolve(b));

export const isInside = (child: string, root: string) => {
  const c = keyOf(child);
  const r = keyOf(root);
  return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
};

/** Shell path → absolute native path; null when it cannot be known (unset variable, relative to nowhere). */
export function toNativePath(raw: string, cwd: string | null): string | null {
  let p = raw;
  if (!p || /[$`*?\0]/.test(p)) return null;
  if (p === '~' || /^~[\\/]/.test(p)) p = os.homedir() + p.slice(1);
  if (WIN) {
    const msys = /^\/([a-zA-Z])(\/.*)?$/.exec(p);
    if (msys) p = `${msys[1].toUpperCase()}:${msys[2] ?? '/'}`;
  }
  if (path.isAbsolute(p)) return path.resolve(p);
  return cwd === null ? null : path.resolve(cwd, p);
}

/** Command line → simple commands of unquoted words. Good enough for paths; not a shell. */
function splitCommands(command: string): string[][] {
  // A heredoc body is data (often a commit message or a script), not commands.
  const src = command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=\r?\n|$)/g, '$3');
  const out: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  const endWord = () => { if (word !== null) words.push(word); word = null; };
  const endCommand = () => { endWord(); if (words.length > 0) out.push(words); words = []; };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const end = src.indexOf(ch, i + 1);
      if (end < 0) break;
      word = (word ?? '') + src.slice(i + 1, end);
      i = end;
    } else if (ch === '\\' && (src[i + 1] === '\n' || src[i + 1] === ' ')) {
      if (src[i + 1] === ' ') word = (word ?? '') + ' ';
      i++;
    } else if (ch === '\n' || ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')') endCommand();
    else if (/\s/.test(ch)) endWord();
    else word = (word ?? '') + ch;
  }
  endCommand();
  return out;
}

const CD = new Set(['cd', 'pushd', 'set-location', 'sl']);
const ADD_VALUE_OPTIONS = new Set(['-b', '-B', '--reason']);

/** Folders a shell command created as worktrees or worked in, in order. */
export function worktreeEventsFromCommand(command: string, startCwd: string | undefined): WorktreeEvent[] {
  if (!/\bworktree\b|\b(?:cd|pushd|sl|set-location)\s|\s-C\s/i.test(command)) return [];
  const events: WorktreeEvent[] = [];
  const vars = new Map<string, string>();
  let cwd: string | null = startCwd ? toNativePath(startCwd, null) : null;
  const expand = (w: string) => w
    .replace(/\$\(pwd\)|\$\{?PWD\}?/g, m => cwd ?? m)
    .replace(/\$\{?(\w+)\}?/g, (m, name: string) => vars.get(name) ?? m);

  for (const raw of splitCommands(command)) {
    const words = raw.map(expand);
    // NAME=value, `export NAME=value`, PowerShell `$name = value`.
    while (words.length > 0) {
      const assign = /^(\w+)=(.*)$/s.exec(words[0]);
      if (assign) { vars.set(assign[1], assign[2]); words.shift(); }
      else if (words[0] === 'export' || words[0] === '{') words.shift();
      else break;
    }
    if (/^\$\w+$/.test(raw[0] ?? '') && raw[1] === '=' && words[2]) { vars.set(raw[0].slice(1), words[2]); continue; }
    const name = words[0]?.toLowerCase();
    if (!name) continue;

    if (CD.has(name)) {
      const target = words.slice(1).find(w => w === '-' || !/^-/.test(w));
      cwd = target && target !== '-' ? toNativePath(target, cwd) : null;
      if (cwd) events.push({ path: cwd });
      continue;
    }
    if (name !== 'git' && name !== 'git.exe') continue;

    let dir = cwd;
    let i = 1;
    for (; i < words.length && words[i].startsWith('-'); i++) {
      if (words[i] === '-C') {
        dir = toNativePath(words[++i] ?? '', dir);
        if (dir) events.push({ path: dir });
      } else if (words[i] === '-c') i++;
    }
    if (words[i] !== 'worktree' || words[i + 1] !== 'add') continue;
    for (i += 2; i < words.length; i++) {
      if (ADD_VALUE_OPTIONS.has(words[i])) i++;
      else if (!words[i].startsWith('-')) {
        const target = toNativePath(words[i], dir);
        if (target) events.push({ path: target, added: true });
        break;
      }
    }
  }
  return events;
}

/** `EnterWorktree` result: "Created worktree at <path> on branch …". */
export function worktreePathFromToolResult(text: string): string | null {
  const m = /\b(?:Created|Entered) worktree at (.+?)(?= on branch |\. |\.?\s*$)/im.exec(text);
  return m ? toNativePath(m[1].replace(/^["'`]|["'`]$/g, ''), null) : null;
}

/** An `add` git refused: the folder may well exist, but it is not this session's. */
export const isFailedWorktreeAdd = (output: string) =>
  /^\s*fatal: .*(?:already|invalid reference|not a git repository|not a valid|could not|cannot)/im.test(output);

/** One event per path, at its last use; keeps every `added` and the newest uses. */
export function compactWorktreeEvents(events: WorktreeEvent[]): WorktreeEvent[] {
  const byPath = new Map<string, WorktreeEvent>();
  for (const e of events) {
    const key = keyOf(e.path);
    const added = e.added || byPath.get(key)?.added;
    byPath.delete(key);
    byPath.set(key, added ? { path: e.path, added: true } : { path: e.path });
  }
  const all = [...byPath.values()];
  const firstUse = all.length - USE_EVENTS_MAX;
  return firstUse <= 0 ? all : all.filter((e, i) => e.added || i >= firstUse);
}

/**
 * The session's worktrees after `events`, last used last. Only an `added` path
 * that `confirm` finds on disk joins; other paths just move a known one to the end.
 */
export function mergeWorktrees(
  existing: string[] | undefined,
  events: WorktreeEvent[] | undefined,
  confirm: (p: string) => boolean,
): string[] | undefined {
  if (!events?.length) return existing;
  const list = [...(existing ?? [])];
  for (const e of events) {
    let at = -1;
    list.forEach((root, i) => {
      if (isInside(e.path, root) && (at < 0 || root.length > list[at].length)) at = i;
    });
    const isKnownRoot = at >= 0 && keyOf(list[at]) === keyOf(e.path);
    if (e.added && !isKnownRoot && confirm(e.path)) list.push(e.path);
    else if (at >= 0) list.push(...list.splice(at, 1));
  }
  return list.length > 0 ? list.slice(-SESSION_WORKTREES_MAX) : undefined;
}

// ── disk ────────────────────────────────────────────────────────────────────

interface GitDirs { common: string; linked: boolean; root: string }

/** The repo `cwd` is in, from its .git files; null outside git. Not cached. */
export function readGitDirs(cwd: string): GitDirs | null {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git');
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isDirectory()) return { common: fs.realpathSync(dotGit), linked: false, root: dir };
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (!m) return null;
      const gitDir = path.resolve(dir, m[1].trim());
      let common: string;
      try {
        common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
      } catch {
        // A submodule has a .git file too, but no commondir.
        return { common: fs.realpathSync(gitDir), linked: false, root: dir };
      }
      return { common: fs.realpathSync(common), linked: true, root: dir };
    } catch { /* not here, try the parent */ }
    if (path.dirname(dir) === dir) return null;
  }
}

const dirsCache = new Map<string, { at: number; dirs: GitDirs | null }>();

function gitDirs(cwd: string): GitDirs | null {
  const now = Date.now();
  const hit = dirsCache.get(cwd);
  if (hit && now - hit.at < DISK_CACHE_MS) return hit.dirs;
  if (dirsCache.size > 500) dirsCache.clear();
  const dirs = readGitDirs(cwd);
  dirsCache.set(cwd, { at: now, dirs });
  return dirs;
}

/** True when `worktree` is, right now, the root of a linked worktree of the repo at `repoCwd`. */
export function isLinkedWorktreeOf(worktree: string, repoCwd: string): boolean {
  const wt = gitDirs(worktree);
  if (!wt?.linked || !sameWorktreePath(wt.root, worktree)) return false;
  const repo = gitDirs(repoCwd);
  return !!repo && keyOf(repo.common) === keyOf(wt.common);
}

/** Root of the linked worktree of `repoCwd`'s repo that `p` lies in, or null. */
export function linkedWorktreeRoot(p: string, repoCwd: string): string | null {
  const root = gitDirs(p)?.root;
  return root && isLinkedWorktreeOf(root, repoCwd) ? root : null;
}

/** Main folder of the repo when `cwd` is the root of a linked worktree; null for any
 *  other existing folder; undefined when `cwd` is gone and nothing can be said. */
export function worktreeMainFolder(cwd: string): string | null | undefined {
  const now = Date.now();
  const hit = mainFolderCache.get(cwd);
  if (hit && now - hit.at < MAIN_FOLDER_CACHE_MS) return hit.main;
  if (mainFolderCache.size > 500) mainFolderCache.clear();
  const main = readMainFolder(cwd);
  mainFolderCache.set(cwd, { at: now, main });
  return main;
}

const mainFolderCache = new Map<string, { at: number; main: string | null | undefined }>();

function readMainFolder(cwd: string): string | null | undefined {
  const dirs = gitDirs(cwd);
  if (dirs?.linked && sameWorktreePath(dirs.root, cwd)) {
    // A bare or relocated git dir has no folder of its own to group under.
    return path.basename(dirs.common) === '.git' ? path.dirname(dirs.common) : null;
  }
  return fs.existsSync(cwd) ? null : undefined;
}

/** Tests only. */
export function clearWorktreeCache(): void { dirsCache.clear(); mainFolderCache.clear(); }
