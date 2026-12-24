/** A message you sent that is long enough to bury the conversation — a pasted
 *  log, a document. Shown folded to one line, like a skill's instructions. */

const MAX_CHARS = 1500;
const MAX_LINES = 25;
const LABEL_MAX = 120;
const PASTED_RE = /<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content\b[^>]*>/g;
const PASTED_TAG_RE = /<\/?pasted_content\b[^>]*>/g;

function lineCount(text: string): number {
  return text.trim().split('\n').length;
}

export function isLongText(text: string | undefined): boolean {
  if (!text) return false;
  return text.length > MAX_CHARS || lineCount(text) > MAX_LINES;
}

function firstLine(text: string): string {
  return text.split('\n').find(l => l.trim())?.trim() ?? '';
}

/** The folded line: your own words first, the pasted text only when there are none. */
export function longTextLabel(text: string): string {
  const line = firstLine(text.replace(PASTED_RE, '\n')) || firstLine(text.replace(PASTED_TAG_RE, '\n'));
  return line.length > LABEL_MAX ? `${line.slice(0, LABEL_MAX - 1).trimEnd()}…` : line;
}

/** How much is folded away: "48 lines", or "3,200 characters" for a wall of text. */
export function longTextSize(text: string): string {
  const lines = lineCount(text);
  return lines > 5 ? `${lines} lines` : `${text.length.toLocaleString('en-US')} characters`;
}
