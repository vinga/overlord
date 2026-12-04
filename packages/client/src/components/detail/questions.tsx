import React from 'react';
import type { ActivityItem, PendingQuestion, PendingQuestionOption, PendingQuestionSet } from '../../types';
import styles from '../DetailPanel.module.css';

// AskUserQuestion tool_result looks like: Your questions have been answered: "Q"="A". ...
// Pull out the chosen answer label(s) so we can show them next to the question.
export function parseQuestionAnswers(resultJson?: string): string[] {
  if (!resultJson) return [];
  const out: string[] = [];
  const re = /"[^"]*"\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(resultJson)) !== null) out.push(m[1]);
  return out;
}

export interface ParsedQuestionOption { label: string; description?: string }
export interface ParsedQuestion { question: string; header?: string; options: ParsedQuestionOption[] }

// Parse the full question(s) + all options from the tool input JSON (best-effort;
// strings are truncated server-side to ~500 chars).
export function parseQuestionInput(inputJson?: string): ParsedQuestion[] {
  if (!inputJson) return [];
  try {
    const parsed = JSON.parse(inputJson) as { questions?: Array<{ question?: string; header?: string; options?: Array<{ label?: string; description?: string }> }> };
    return (parsed.questions ?? [])
      .filter(q => q.question)
      .map(q => ({
        question: q.question!,
        header: q.header,
        options: (q.options ?? []).map(o => ({ label: o.label ?? '', description: o.description })).filter(o => o.label),
      }));
  } catch {
    return [];
  }
}

// Build the PendingQuestionSet shape QuestionPrompt expects from the tool input JSON.
export function questionInputToSet(inputJson?: string): PendingQuestionSet | null {
  if (!inputJson) return null;
  try {
    const parsed = JSON.parse(inputJson) as Pick<PendingQuestionSet, 'kind' | 'step'> & { questions?: Array<Partial<PendingQuestion> & { options?: Array<Partial<PendingQuestionOption>> }> };
    const questions = (parsed.questions ?? [])
      .filter(q => q.question)
      .map(q => ({
        question: q.question!,
        header: q.header,
        multiSelect: q.multiSelect ?? false,
        cursor: q.cursor,
        options: (q.options ?? []).map(o => ({
          label: o.label ?? '', description: o.description, preview: o.preview,
          builtin: o.builtin, freeText: o.freeText, checked: o.checked, value: o.value,
        })).filter(o => o.label),
      }));
    // `kind` and `step` ride through the same JSON so a CLI modal keeps its answering
    // rules after the round-trip; anything but 'system' / 'agy' is the ordinary tool menu.
    const kind = parsed.kind === 'system' || parsed.kind === 'agy' ? parsed.kind : undefined;
    return questions.length > 0
      ? { questions, ...(kind ? { kind } : {}), ...(parsed.step ? { step: parsed.step } : {}) }
      : null;
  } catch {
    return null;
  }
}

// Renders an AskUserQuestion entry inline in the conversation as a Q&A block,
// with the full question + every option, chosen highlighted, expandable.
export function QuestionEntry({ item, styles, stale }: { item: ActivityItem; styles: Record<string, string>; stale?: boolean }) {
  const [expanded, setExpanded] = React.useState(false);
  const answers = parseQuestionAnswers(item.resultJson);
  const parsed = parseQuestionInput(item.inputJson);
  // Fallback to the flat content/answers when input JSON is unavailable.
  const questions: ParsedQuestion[] = parsed.length > 0
    ? parsed
    : (item.content?.trim() ? item.content.trim().split(' · ').map(q => ({ question: q, options: [] })) : []);
  // Skip the streaming artifact: an AskUserQuestion tool_use with no question and no answer.
  if (questions.length === 0 && answers.length === 0) return null;
  const pending = answers.length === 0;
  // A tool_result with no parseable answer is a decline (Esc, or "Type something" /
  // "Chat about this") — not a question still waiting on the user.
  const declined = pending && !!item.resultJson;
  const hasOptions = questions.some(q => q.options.length > 0);
  return (
    <div className={styles.qaEntry}>
      <div className={styles.qaLabel}>
        <span className={styles.qaIcon}>?</span>
        Question{questions.length > 1 ? 's' : ''}
        {pending && (
          <span className={styles.qaPending} title={(stale || declined) ? 'The terminal is no longer showing this menu — answer in the message box instead.' : undefined}>
            {declined ? 'declined' : stale ? 'no longer on screen' : 'awaiting answer'}
          </span>
        )}
        {hasOptions && (
          <button className={styles.qaToggle} onClick={() => setExpanded(e => !e)}>
            {expanded ? 'hide options' : 'show options'}
          </button>
        )}
      </div>
      {questions.length > 0 ? questions.map((q, i) => {
        const chosen = answers[i];
        return (
          <div key={i} className={styles.qaRow}>
            {q.header && <div className={styles.qaHeader}>{q.header}</div>}
            <div className={styles.qaQuestion}>{q.question}</div>
            {expanded && q.options.length > 0 ? (
              <div className={styles.qaOptions}>
                {q.options.map((opt, oi) => {
                  const isChosen = chosen != null && opt.label === chosen;
                  return (
                    <div key={oi} className={`${styles.qaOption} ${isChosen ? styles.qaOptionChosen : ''}`}>
                      <span className={styles.qaOptionMark}>{isChosen ? '✓' : ''}</span>
                      <span className={styles.qaOptionBody}>
                        <span className={styles.qaOptionLabel}>{opt.label}</span>
                        {opt.description && <span className={styles.qaOptionDesc}>{opt.description}</span>}
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : (
              chosen && <div className={styles.qaAnswer}>{chosen}</div>
            )}
          </div>
        );
      }) : answers.map((a, i) => (
        <div key={i} className={styles.qaRow}><div className={styles.qaAnswer}>{a}</div></div>
      ))}
    </div>
  );
}

export interface ParsedTaskNotification {
  summary: string;
  status: string;
  /** Present for a harness Monitor notification: what the watch is called, what
   *  kind of notice this is, and the raw <event> payload (events + expiry). */
  monitor?: { description: string; kind: 'event' | 'ended' | 'expired'; event?: string };
}

export function parseTaskNotification(content: string): ParsedTaskNotification | null {
  if (!content.trimStart().startsWith('<task-notification>')) return null;
  const summary = content.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.trim() ?? 'Task completed';
  const status = content.match(/<status>([\s\S]*?)<\/status>/)?.[1]?.trim() ?? 'completed';
  const event = content.match(/<event>([\s\S]*?)<\/event>/)?.[1]?.trim();
  const ended = summary.match(/^Monitor \\?"([\s\S]*?)\\?" stream ended$/);
  if (ended) return { summary, status, monitor: { description: ended[1], kind: 'ended' } };
  const ev = summary.match(/^Monitor event: \\?"([\s\S]*?)\\?"$/);
  if (ev) {
    const kind = event?.startsWith('[Monitor expired') ? 'expired' : 'event';
    return { summary, status, monitor: { description: ev[1], kind, event } };
  }
  return { summary, status };
}
