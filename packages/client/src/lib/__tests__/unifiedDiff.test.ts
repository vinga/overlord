import { describe, expect, it } from 'vitest';
import { diffSummary, parseUnifiedDiff, splitRows } from '../unifiedDiff';

const GIT = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,3 +10,4 @@ function a() {
 keep
-old
+new
+more
 tail
diff --git a/docs/b.md b/docs/b.md
new file mode 100644
--- /dev/null
+++ b/docs/b.md
@@ -0,0 +1 @@
+hello
\\ No newline at end of file
`;

describe('parseUnifiedDiff', () => {
  it('reads files, hunks, line numbers and counts', () => {
    const files = parseUnifiedDiff(GIT);
    expect(files.map(f => [f.path, f.added, f.removed, f.status])).toEqual([
      ['src/a.ts', 2, 1, undefined],
      ['docs/b.md', 1, 0, 'added'],
    ]);
    const rows = files[0].hunks[0].rows;
    expect(files[0].hunks[0].header).toMatch(/^@@ -10,3 \+10,4 @@/);
    expect(rows.map(r => [r.type, r.oldLine, r.newLine])).toEqual([
      ['ctx', 10, 10], ['del', 11, undefined], ['add', undefined, 11], ['add', undefined, 12], ['ctx', 12, 13],
    ]);
    expect(files[1].hunks[0].rows.at(-1)).toEqual({ type: 'note', text: 'No newline at end of file' });
    expect(diffSummary(files)).toBe('2 files · +3 −1');
  });

  it('reads a rename and a diff without the git header', () => {
    const renamed = parseUnifiedDiff('diff --git a/x.ts b/y.ts\nsimilarity index 90%\nrename from x.ts\nrename to y.ts\n');
    expect(renamed[0]).toMatchObject({ path: 'y.ts', oldPath: 'x.ts', status: 'renamed', hunks: [] });
    const plain = parseUnifiedDiff('--- a.txt\t2026-01-01\n+++ a.txt\t2026-01-02\n@@ -1 +1 @@\n-a\n+b\n');
    expect(plain).toHaveLength(1);
    expect(plain[0]).toMatchObject({ path: 'a.txt', added: 1, removed: 1 });
  });

  it('never throws on text that is not a diff', () => {
    const files = parseUnifiedDiff('just some words\n+ and a plus');
    expect(files).toHaveLength(1);
    expect(files[0].path).toBe('');
    expect(files[0].hunks[0].rows.map(r => r.type)).toEqual(['note', 'add']);
  });
});

describe('splitRows', () => {
  it('pairs a run of deletions with the additions after it, context on both sides', () => {
    const [file] = parseUnifiedDiff('--- a\n+++ b\n@@ -1,4 +1,4 @@\n keep\n-a\n-b\n+A\n tail\n');
    const pairs = splitRows(file.hunks[0].rows);
    expect(pairs.map(p => [p.left?.text, p.left?.type, p.right?.text, p.right?.type])).toEqual([
      ['keep', 'ctx', 'keep', 'ctx'],
      ['a', 'del', 'A', 'add'],
      ['b', 'del', undefined, undefined],
      ['tail', 'ctx', 'tail', 'ctx'],
    ]);
  });
});
