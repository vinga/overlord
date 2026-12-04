/** Long text the harness sends in the user's name: a skill's instructions, or
 *  the summary that opens a continued session. Shown folded to one line. */

const SKILL_PREFIX = 'Base directory for this skill';
const SUMMARY_PREFIX = 'This session is being continued from a previous conversation';

export function isHarnessText(text: string | undefined): boolean {
  if (!text) return false;
  return text.startsWith(SKILL_PREFIX) || text.trimStart().startsWith(SUMMARY_PREFIX);
}

/** The folded line: "Skill · hy-feature-release", or "Earlier conversation summary". */
export function harnessLabel(text: string): string {
  if (!text.startsWith(SKILL_PREFIX)) return 'Earlier conversation summary';
  const firstLine = text.split('\n', 1)[0];
  const dir = firstLine.slice(firstLine.indexOf(':') + 1).trim().replace(/\/+$/, '');
  const name = dir.split('/').pop();
  return name ? `Skill · ${name}` : 'Skill instructions';
}
