/**
 * Question marks for dictated text. Speech recognition in the browser returns
 * words only — no intonation, and almost never a "?". A sentence that opens
 * with a question word gets one. A guess: "jak skończysz, wypchnij to" will be
 * marked too, which is why it can be switched off.
 */

const QUESTION_STARTS = [
  // Polish
  'czy', 'jak', 'jaki', 'jaka', 'jakie', 'jakiej', 'jakich', 'co', 'czego', 'czemu', 'dlaczego',
  'gdzie', 'kiedy', 'ile', 'który', 'która', 'które', 'którego', 'której', 'których',
  'kto', 'kogo', 'komu', 'skąd', 'dokąd', 'po co', 'na czym', 'o co', 'w czym', 'a czy', 'a co', 'a jak',
  // English
  'what', 'why', 'how', 'where', 'when', 'who', 'which', 'whose',
  'can', 'could', 'should', 'would', 'will', 'is', 'are', 'do', 'does', 'did', 'have', 'has',
];

function startsWithQuestionWord(sentence: string): boolean {
  const head = sentence.trimStart().toLowerCase();
  return QUESTION_STARTS.some(w => head === w || head.startsWith(`${w} `) || head.startsWith(`${w},`));
}

/** Mark each sentence that opens with a question word. Sentences already
 *  ending in "?" or "!" are left as they are; a final "." becomes "?". */
export function addQuestionMarks(text: string): string {
  // Split after sentence-ending punctuation, keeping it with its sentence.
  const parts = text.match(/[^.!?]+[.!?]*\s*/g);
  if (!parts) return text;
  return parts.map(part => {
    const trailing = part.match(/\s*$/)?.[0] ?? '';
    const body = part.slice(0, part.length - trailing.length);
    if (!body.trim() || /[?!]$/.test(body) || !startsWithQuestionWord(body)) return part;
    return `${body.replace(/[.,;:]+$/, '')}?${trailing}`;
  }).join('');
}

const AUTO_Q_KEY = 'overlord:mobileAutoQuestion';

/** On unless switched off on this device. */
export function readAutoQuestion(): boolean {
  try { return localStorage.getItem(AUTO_Q_KEY) !== '0'; } catch { return true; }
}

export function writeAutoQuestion(on: boolean): void {
  try { localStorage.setItem(AUTO_Q_KEY, on ? '1' : '0'); } catch { /* private mode */ }
}
