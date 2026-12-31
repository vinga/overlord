import type { DecisionItem, SessionView, StageItem, StageState } from '../../types';
import { answerPinTime, isAnswerPin } from '../../lib/answerPin';
import { diffSummary, parseUnifiedDiff } from '../../lib/unifiedDiff';

export const STAGE_ICON: Record<StageState, string> = { done: '✅', running: '▶️', paused: '⏸️', open: '⬜', skipped: '⏭️' };

/** Ids of the built-in cards; `PUT /api/views` refuses them. */
export const BACKGROUND_VIEW_ID = 'background';
export const stepsViewId = (group: string) => `steps:${group}`;

export const decisionsOf = (v: SessionView): DecisionItem[] => (v.component === 'Decisions' ? (v.data.items as DecisionItem[] | undefined) ?? [] : []);
export const stagesOf = (v: SessionView): StageItem[] => (v.component === 'Stages' ? (v.data.items as StageItem[] | undefined) ?? [] : []);

/** Short answers sit on one line; long ones, or ones that say what they lead to, stack. */
export const INLINE_LABEL_MAX = 18;
export function optionLayout(d: DecisionItem): 'inline' | 'stacked' {
  return d.options.every(o => o.label.length <= INLINE_LABEL_MAX && !o.result) ? 'inline' : 'stacked';
}

/** When a pinned answer was written: "31.12, 17:21". */
export const answerWritten = (surfaceId: string): string =>
  answerPinTime(surfaceId)?.toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) ?? '';

/** The one line a collapsed view shows. */
export function viewSummary(v: SessionView): string {
  if (v.component === 'Decisions') {
    const items = decisionsOf(v);
    const waiting = items.filter(d => v.answered?.[d.id] === undefined).length;
    return waiting ? `${waiting} waiting` : `${items.length} answered`;
  }
  if (v.component === 'Stages') {
    const items = stagesOf(v);
    const closed = items.filter(s => s.state === 'done' || s.state === 'skipped').length;
    const current = items.find(s => s.state !== 'done' && s.state !== 'skipped');
    return current ? `${current.name} ${STAGE_ICON[current.state]} · ${closed} of ${items.length}` : `done · ${items.length} of ${items.length}`;
  }
  if (v.component === 'Diff') return diffSummary(parseUnifiedDiff(v.data.diff ?? ''));
  // Its title already is the first line: say when it was written instead.
  if (isAnswerPin(v.surfaceId)) return answerWritten(v.surfaceId);
  // A table's header row says nothing on its own: the title carries such a view.
  const first = (v.data.markdown ?? '').split('\n').find(l => l.trim()) ?? '';
  if (first.trim().startsWith('|')) return '';
  const line = first.replace(/^[#>\s*-]+/, '').replace(/[*_`]/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim();
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

/** Views that wait on the user first; otherwise the producer's order. */
export function orderViews(views: readonly SessionView[]): SessionView[] {
  return [...views.filter(v => v.attention), ...views.filter(v => !v.attention)];
}

export interface ViewActionResult { userMessage: string }

/** Ask the server for the prompt of a click (it builds the text from the stored
 *  view and records the answer). null = refused or unreachable. */
export async function requestViewAction(
  overlordId: string, surfaceId: string, name: 'answer' | 'explain' | 'refresh', context: { decision?: string; options?: string[] },
): Promise<ViewActionResult | null> {
  try {
    const res = await fetch('/api/views/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ overlordId, surfaceId, name, context }),
    });
    if (!res.ok) return null;
    const body = await res.json() as { action?: { userMessage?: string } };
    return body.action?.userMessage ? { userMessage: body.action.userMessage } : null;
  } catch {
    return null;
  }
}

export function removeView(overlordId: string, surfaceId: string): void {
  void fetch(`/api/views/${encodeURIComponent(surfaceId)}?overlordId=${encodeURIComponent(overlordId)}`, { method: 'DELETE' }).catch(() => { /* next snapshot shows the truth */ });
}
