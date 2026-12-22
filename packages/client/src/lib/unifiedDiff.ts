/** Parse unified diff text (`git diff`, `diff -u`) into files → hunks → rows.
 *  Never throws: text it cannot place becomes context rows of one unnamed file. */

export interface UDiffRow {
  type: 'add' | 'del' | 'ctx' | 'note';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface UDiffHunk {
  /** The `@@ -a,b +c,d @@ …` line. */
  header: string;
  rows: UDiffRow[];
}

export interface UDiffFile {
  /** New path ('' when the diff names no file). */
  path: string;
  /** Old path when the file was renamed. */
  oldPath?: string;
  status?: 'added' | 'deleted' | 'renamed' | 'binary';
  added: number;
  removed: number;
  hunks: UDiffHunk[];
}

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

const stripPrefix = (p: string): string => {
  const t = p.trim().replace(/\t.*$/, '');
  if (t === '/dev/null') return '';
  return t.replace(/^[ab]\//, '');
};

export function parseUnifiedDiff(text: string): UDiffFile[] {
  const files: UDiffFile[] = [];
  let file: UDiffFile | null = null;
  let hunk: UDiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  const newFile = (path = ''): UDiffFile => {
    const f: UDiffFile = { path, added: 0, removed: 0, hunks: [] };
    files.push(f);
    hunk = null;
    return f;
  };
  const ensureHunk = (): UDiffHunk => {
    if (!file) file = newFile();
    if (!hunk) { hunk = { header: '', rows: [] }; file.hunks.push(hunk); }
    return hunk;
  };

  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      file = newFile(m ? m[2] : '');
      continue;
    }
    const hm = HUNK_RE.exec(line);
    if (hm) {
      if (!file) file = newFile();
      oldLine = Number(hm[1]);
      newLine = Number(hm[2]);
      hunk = { header: line, rows: [] };
      file.hunks.push(hunk);
      continue;
    }
    // File headers only count before the first hunk of a file.
    if (!hunk) {
      if (line.startsWith('--- ')) {
        const p = stripPrefix(line.slice(4));
        if (!file) file = newFile();
        if (!p) file.status = 'added';
        else if (!file.path) file.path = p;
        continue;
      }
      if (line.startsWith('+++ ')) {
        const p = stripPrefix(line.slice(4));
        if (!file) file = newFile();
        if (!p) file.status = 'deleted';
        else file.path = p;
        continue;
      }
      if (file) {
        if (line.startsWith('rename from ')) { file.oldPath = line.slice(12); file.status = 'renamed'; continue; }
        if (line.startsWith('rename to ')) { file.path = line.slice(10); continue; }
        if (line.startsWith('new file mode')) { file.status = 'added'; continue; }
        if (line.startsWith('deleted file mode')) { file.status = 'deleted'; continue; }
        if (line.startsWith('Binary files ')) { file.status = 'binary'; continue; }
        if (/^(index |similarity index|dissimilarity index|old mode|new mode|copy from|copy to)/.test(line)) continue;
      }
      if (line === '') continue;
    }
    const h = ensureHunk();
    if (line.startsWith('+')) { h.rows.push({ type: 'add', text: line.slice(1), newLine: newLine++ }); file!.added++; }
    else if (line.startsWith('-')) { h.rows.push({ type: 'del', text: line.slice(1), oldLine: oldLine++ }); file!.removed++; }
    else if (line.startsWith('\\')) h.rows.push({ type: 'note', text: line.slice(1).trim() });
    else if (line.startsWith(' ')) h.rows.push({ type: 'ctx', text: line.slice(1), oldLine: oldLine++, newLine: newLine++ });
    // A blank line inside a hunk is usually an editor-stripped " " context line.
    else if (line === '') h.rows.push({ type: 'ctx', text: '', oldLine: oldLine++, newLine: newLine++ });
    else h.rows.push({ type: 'note', text: line });
  }
  // A trailing blank line (text ended with "\n") is not content.
  for (const f of files) {
    const last = f.hunks[f.hunks.length - 1];
    const tail = last?.rows[last.rows.length - 1];
    if (tail && tail.type === 'ctx' && tail.text === '') last.rows.pop();
  }
  return files;
}

export interface SplitPair { left?: UDiffRow; right?: UDiffRow; note?: UDiffRow }

/** Rows of one hunk as side-by-side pairs: context on both sides, a run of
 *  deletions next to the run of additions that follows it, line by line. */
export function splitRows(rows: readonly UDiffRow[]): SplitPair[] {
  const out: SplitPair[] = [];
  let dels: UDiffRow[] = [];
  let adds: UDiffRow[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) out.push({ left: dels[i], right: adds[i] });
    dels = []; adds = [];
  };
  for (const r of rows) {
    if (r.type === 'del') { if (adds.length) flush(); dels.push(r); }
    else if (r.type === 'add') adds.push(r);
    else { flush(); out.push(r.type === 'note' ? { note: r } : { left: r, right: r }); }
  }
  flush();
  return out;
}

/** "2 files · +25 −3" — the folded card's line. */
export function diffSummary(files: readonly UDiffFile[]): string {
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  return `${files.length} file${files.length === 1 ? '' : 's'} · +${added} −${removed}`;
}
