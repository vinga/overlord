/** Strict on purpose: the value also lands in a shell command (Bridge / Direct). */
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}(\[1m\])?$/;

export const CLAUDE_MODEL_ERROR =
  'model must be a Claude alias (fable, opus, sonnet, haiku, opusplan, best; optional [1m]) or a full model name';

/** `model` of a spawn request. Absent, empty or "default" → undefined (no flag).
 *  Checks the shape only: claude itself reports an unknown name on the first turn. */
export function parseClaudeModel(raw: unknown): { ok: true; model?: string } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== 'string') return { ok: false };
  const model = raw.trim();
  if (!model || model === 'default') return { ok: true };
  return MODEL_RE.test(model) ? { ok: true, model } : { ok: false };
}
