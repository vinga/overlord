// Markdown treats `\` before ASCII punctuation as an escape, so the Windows
// path `C:\repo\.shots\a.png` renders as `C:\repo.shots\a.png`: the path no
// longer exists and its file link dead-ends. Double such a backslash inside a
// Windows path so the rendered text keeps it. Code spans and fences are left
// alone — markdown does not unescape there.

const CODE = /(`{3,}[\s\S]*?(?:`{3,}|$)|~{3,}[\s\S]*?(?:~{3,}|$)|`[^`\n]*`)/;
const WIN_PATH = /(?<![\w\\])[A-Za-z]:\\[^\s<>"'`|]*/g;
// A lone backslash (not already doubled) followed by ASCII punctuation.
const ESCAPABLE = /(?<!\\)\\(?=[!-/:-@[-`{-~])(?!\\)/g;

export function keepWindowsPathBackslashes(md: string): string {
  if (!/[A-Za-z]:\\/.test(md)) return md;
  return md
    .split(CODE)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(WIN_PATH, (p) => p.replace(ESCAPABLE, '\\\\'))))
    .join('');
}
