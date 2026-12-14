/** Agents start the text that answers the user's question with this marker
 *  (a default agent rule, see agentInstructions.ts). The Q&A index prefers the
 *  marked text over its "last text of the turn" guess; everywhere Overlord shows
 *  the text, the marker is removed. */
export const ANSWER_MARKER = '<!--ovr:answer-->';

const MARKER_RE = /[ \t]*<!--\s*ovr:answer\s*-->[ \t]*\r?\n?/g;

export function hasAnswerMarker(text: string): boolean {
  return text.includes('ovr:answer') && new RegExp(MARKER_RE.source).test(text);
}

export function stripAnswerMarker(text: string): string {
  return text.includes('ovr:answer') ? text.replace(MARKER_RE, '') : text;
}
