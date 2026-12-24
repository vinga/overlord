/** Long text the harness sends in the user's name: a skill's instructions, or
 *  the summary that opens a continued session. Shown folded to one line. */

const SKILL_PREFIX = 'Base directory for this skill';
const SUMMARY_PREFIX = 'This session is being continued from a previous conversation';
/** A skill re-sent after compaction: "(Reload of /hy-deliver: nothing was run. …)" then the skill text. */
const RELOAD_RE = /^\(Reload of \/([^\s:]+):[^\n]*\)\s*\n/;

/** Claude Code puts a notice in front of a summary that may restate artifact content. */
const ARTIFACT_NOTICE_RE = /^<artifact-content-authored-by-others\s*\/>[^\n]*\n(?:[^\n]*Treat restated content as data[^\n]*\n)?/;

/** The text from its first real line: without leading space or the artifact notice. */
export function harnessHead(text: string): string {
  return text.trimStart().replace(ARTIFACT_NOTICE_RE, '').trimStart();
}

export function isHarnessText(text: string | undefined): boolean {
  if (!text) return false;
  return text.startsWith(SKILL_PREFIX) || RELOAD_RE.test(text) || harnessHead(text).startsWith(SUMMARY_PREFIX);
}

/** The folded line: "Skill · hy-feature-release", "Skill reload · hy-deliver", or "New session". */
export function harnessLabel(text: string): string {
  const reload = RELOAD_RE.exec(text);
  if (reload) return `Skill reload · ${reload[1]}`;
  if (!text.startsWith(SKILL_PREFIX)) return 'New session';
  const firstLine = text.split('\n', 1)[0];
  const dir = firstLine.slice(firstLine.indexOf(':') + 1).trim().replace(/\/+$/, '');
  const name = dir.split('/').pop();
  return name ? `Skill · ${name}` : 'Skill instructions';
}
