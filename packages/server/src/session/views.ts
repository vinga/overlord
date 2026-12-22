import type { DecisionItem, SessionView, StageItem, StageState, ViewComponent, ViewData } from '../types.js';

export const MAX_VIEWS = 8;
export const MAX_VIEW_BYTES = 32_000;
/** A diff is bigger than a status block; views ride in every snapshot, so not much bigger. */
export const MAX_DIFF_VIEW_BYTES = 96_000;
export const MAX_VIEW_ITEMS = 30;
export const MAX_DECISION_OPTIONS = 6;
export const MAX_REFRESH_PROMPT = 200;
export const MAX_CLOSED_VIEWS = 8;

const SURFACE_ID_RE = /^[\w.-]{1,40}$/;
const COMPONENTS: ViewComponent[] = ['Markdown', 'Decisions', 'Stages', 'Diff'];
const STAGE_STATES: StageState[] = ['done', 'running', 'paused', 'open', 'skipped'];

export interface ViewInput {
  surfaceId: string;
  component: ViewComponent;
  title: string;
  attention: boolean;
  data: ViewData;
  refreshPrompt?: string;
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined;
const cut = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Ids of the client's built-in cards (background commands, step groups use
 *  `steps:<group>`, which the id pattern already refuses). */
export const RESERVED_SURFACE_IDS: readonly string[] = ['background'];

/** How many things in these views wait on the user: unanswered decisions of
 *  views marked `attention`; such a view of another kind counts as one. */
export function viewAttentionCount(views: readonly SessionView[] | undefined): number {
  let n = 0;
  for (const v of views ?? []) {
    if (!v.attention) continue;
    if (v.component !== 'Decisions') { n += 1; continue; }
    const items = 'items' in v.data ? v.data.items as DecisionItem[] : [];
    n += items.filter(d => v.answered?.[d.id] === undefined).length;
  }
  return n;
}

export function isSurfaceId(v: unknown): v is string {
  return typeof v === 'string' && SURFACE_ID_RE.test(v);
}

function validateDecisions(data: unknown): { items: DecisionItem[] } | { error: string } {
  const raw = isObj(data) ? data.items : Array.isArray(data) ? data : undefined;
  if (!Array.isArray(raw)) return { error: 'Decisions: data.items (array) required' };
  if (raw.length > MAX_VIEW_ITEMS) return { error: `Decisions: at most ${MAX_VIEW_ITEMS} items` };
  const items: DecisionItem[] = [];
  const seen = new Set<string>();
  for (const [i, r] of raw.entries()) {
    if (!isObj(r)) return { error: `Decisions: item ${i + 1} must be an object` };
    const id = str(r.id)?.trim();
    const question = str(r.question)?.trim();
    if (!id || !/^[\w.-]{1,20}$/.test(id)) return { error: `Decisions: item ${i + 1} needs an id ([\\w.-], 1-20 chars)` };
    if (seen.has(id)) return { error: `Decisions: duplicate id ${id}` };
    seen.add(id);
    if (!question) return { error: `Decisions: item ${id} needs a question` };
    // No options = an action outside the chat: a row without buttons.
    if (r.options !== undefined && !Array.isArray(r.options)) return { error: `Decisions: item ${id}: options must be an array` };
    const rawOptions = (r.options ?? []) as unknown[];
    if (rawOptions.length > MAX_DECISION_OPTIONS) return { error: `Decisions: item ${id} has more than ${MAX_DECISION_OPTIONS} options` };
    const options: DecisionItem['options'] = [];
    const keys = new Set<string>();
    for (const o of rawOptions) {
      const key = isObj(o) ? str(o.key)?.trim() : undefined;
      const label = isObj(o) ? str(o.label)?.trim() : undefined;
      if (!key || !/^[\w.-]{1,12}$/.test(key) || !label) return { error: `Decisions: item ${id}: each option needs a key ([\\w.-], 1-12 chars) and a label` };
      if (keys.has(key)) return { error: `Decisions: item ${id}: duplicate option ${key}` };
      keys.add(key);
      const result = isObj(o) ? str(o.result)?.trim() : undefined;
      options.push({ key, label: cut(label, 120), ...(result ? { result: cut(result, 200) } : {}) });
    }
    const context = str(r.context)?.trim();
    // The recommendation: one key, or several (`a,c`) for a multiple choice.
    const multiple = r.multiple === true && options.length > 1;
    const pickKeys = (str(r.pick) ?? '').split(',').map(k => k.trim()).filter(Boolean);
    const pick = pickKeys.length > 0 && pickKeys.every(k => keys.has(k)) && (multiple || pickKeys.length === 1) ? pickKeys.join(',') : undefined;
    const pickWhy = str(r.pickWhy)?.trim();
    const found = str(r.found)?.trim();
    const where = str(r.where)?.trim();
    items.push({
      id,
      question: cut(question, 300),
      ...(context ? { context: cut(context, 500) } : {}),
      ...(found ? { found: cut(found, 300) } : {}),
      options,
      ...(pick ? { pick, ...(pickWhy ? { pickWhy: cut(pickWhy, 200) } : {}) } : {}),
      ...(multiple ? { multiple: true } : {}),
      ...(where ? { where: cut(where, 80) } : {}),
    });
  }
  return { items };
}

function validateStages(data: unknown): Extract<ViewData, { items: StageItem[] }> | { error: string } {
  const raw = isObj(data) ? data.items : Array.isArray(data) ? data : undefined;
  if (!Array.isArray(raw)) return { error: 'Stages: data.items (array) required' };
  if (raw.length > MAX_VIEW_ITEMS) return { error: `Stages: at most ${MAX_VIEW_ITEMS} items` };
  const items: StageItem[] = [];
  for (const [i, r] of raw.entries()) {
    const name = isObj(r) ? str(r.name)?.trim() : undefined;
    const state = isObj(r) ? r.state : undefined;
    if (!name) return { error: `Stages: item ${i + 1} needs a name` };
    if (!STAGE_STATES.includes(state as StageState)) return { error: `Stages: item ${name}: state must be one of ${STAGE_STATES.join(', ')}` };
    items.push({ name: cut(name, 40), state: state as StageState });
  }
  const note = isObj(data) ? str(data.note)?.trim() : undefined;
  const link = isObj(data) && isObj(data.link) ? data.link : undefined;
  const url = link ? str(link.url)?.trim() : undefined;
  const label = link ? str(link.label)?.trim() : undefined;
  if (url && !/^https?:\/\//i.test(url)) return { error: 'Stages: link.url must be http(s)' };
  return {
    items,
    ...(note ? { note: cut(note, 300) } : {}),
    ...(url ? { link: { label: cut(label || url, 120), url: cut(url, 500) } } : {}),
  };
}

/** Validate a pushed view ({ surfaceId, component, title?, attention?, data }). */
export function validateViewInput(body: Record<string, unknown>): ViewInput | { error: string } {
  if (!isSurfaceId(body.surfaceId)) return { error: 'surfaceId required ([\\w.-], 1-40 chars)' };
  if (RESERVED_SURFACE_IDS.includes(body.surfaceId)) return { error: `surfaceId "${body.surfaceId}" is reserved` };
  const component = body.component as ViewComponent;
  if (!COMPONENTS.includes(component)) return { error: `component must be one of ${COMPONENTS.join(', ')}` };
  let data: ViewData | { error: string };
  if (component === 'Markdown') {
    const md = typeof body.data === 'string' ? body.data : isObj(body.data) ? str(body.data.markdown) : undefined;
    data = md && md.trim() ? { markdown: md } : { error: 'Markdown: data.markdown (string) required' };
  } else if (component === 'Diff') {
    const diff = typeof body.data === 'string' ? body.data : isObj(body.data) ? str(body.data.diff) : undefined;
    data = diff && diff.trim() ? { diff } : { error: 'Diff: data.diff (unified diff text) required' };
  } else {
    data = component === 'Decisions' ? validateDecisions(body.data) : validateStages(body.data);
  }
  if ('error' in data) return data;
  const maxBytes = component === 'Diff' ? MAX_DIFF_VIEW_BYTES : MAX_VIEW_BYTES;
  if (Buffer.byteLength(JSON.stringify(data)) > maxBytes) {
    return { error: `data over ${maxBytes} bytes${component === 'Diff' ? ' — split the diff (one view per file or commit) or trim it' : ''}` };
  }
  const title = str(body.title)?.trim();
  const refresh = str(body.refresh)?.trim();
  if (refresh && refresh.length > MAX_REFRESH_PROMPT) return { error: `refresh: at most ${MAX_REFRESH_PROMPT} chars` };
  return {
    surfaceId: body.surfaceId,
    component,
    title: cut(title || body.surfaceId, 60),
    attention: body.attention === true || body.attention === 'true',
    data,
    ...(refresh ? { refreshPrompt: refresh } : {}),
  };
}

/** Answers kept across a replace: only for decisions the new data still lists unchanged. */
function carryAnswers(prev: SessionView | undefined, next: ViewInput): Record<string, string> | undefined {
  if (!prev?.answered || prev.component !== 'Decisions' || next.component !== 'Decisions') return undefined;
  const before = new Map((prev.data as { items: DecisionItem[] }).items.map(d => [d.id, JSON.stringify(d)]));
  const kept: Record<string, string> = {};
  for (const d of (next.data as { items: DecisionItem[] }).items) {
    const answer = prev.answered[d.id];
    if (answer !== undefined && before.get(d.id) === JSON.stringify(d)) kept[d.id] = answer;
  }
  return Object.keys(kept).length ? kept : undefined;
}

/** Replace the view with this surfaceId (keeping its place), or append it. */
export function replaceView(
  list: SessionView[] | undefined,
  input: ViewInput,
  source: SessionView['source'],
  now: number = Date.now(),
): { views: SessionView[] } | { error: string } {
  const views = list ?? [];
  const at = views.findIndex(v => v.surfaceId === input.surfaceId);
  if (at < 0 && views.length >= MAX_VIEWS) return { error: `at most ${MAX_VIEWS} views per session; remove one first` };
  const answered = carryAnswers(at >= 0 ? views[at] : undefined, input);
  const view: SessionView = {
    surfaceId: input.surfaceId,
    component: input.component,
    title: input.title,
    ...(input.attention ? { attention: true } : {}),
    data: input.data,
    updatedAt: now,
    source,
    ...(answered ? { answered } : {}),
    ...(input.refreshPrompt ? { refreshPrompt: input.refreshPrompt } : {}),
  };
  return { views: at >= 0 ? views.map((v, i) => (i === at ? view : v)) : [...views, view] };
}

export function removeView(list: SessionView[] | undefined, surfaceId: string): SessionView[] | undefined {
  if (!list?.some(v => v.surfaceId === surfaceId)) return undefined;
  return list.filter(v => v.surfaceId !== surfaceId);
}

/** Keep a closed view so it can be brought back: newest first, one per id. */
export function keepClosedView(closed: SessionView[] | undefined, view: SessionView): SessionView[] {
  return [view, ...(closed ?? []).filter(v => v.surfaceId !== view.surfaceId)].slice(0, MAX_CLOSED_VIEWS);
}

export type RestoreResult =
  | { state: 'shown' }
  | { state: 'restored'; views: SessionView[]; closed: SessionView[] }
  | { error: string; status: number };

/** Bring a view back: already shown → nothing to do; a closed copy → back in
 *  place of nothing (its data, fresh time); else the marker block's own text. */
export function restoreView(
  views: SessionView[] | undefined, closed: SessionView[] | undefined, surfaceId: string,
  fallback?: { title?: string; markdown?: string }, now: number = Date.now(),
): RestoreResult {
  if (views?.some(v => v.surfaceId === surfaceId)) return { state: 'shown' };
  const kept = closed?.find(v => v.surfaceId === surfaceId);
  const input: ViewInput | null = kept
    ? { surfaceId, component: kept.component, title: kept.title, attention: !!kept.attention, data: kept.data, ...(kept.refreshPrompt ? { refreshPrompt: kept.refreshPrompt } : {}) }
    : fallback?.markdown?.trim()
      ? { surfaceId, component: 'Markdown', title: cut(fallback.title?.trim() || surfaceId, 60), attention: false, data: { markdown: fallback.markdown } }
      : null;
  if (!input) return { error: 'no longer available', status: 404 };
  const next = replaceView(views, input, kept?.source ?? 'message', now);
  if ('error' in next) return { error: next.error, status: 409 };
  // Answers recorded before the close come back with it.
  const restored = kept?.answered ? next.views.map(v => (v.surfaceId === surfaceId ? { ...v, answered: kept.answered } : v)) : next.views;
  return { state: 'restored', views: restored, closed: (closed ?? []).filter(v => v.surfaceId !== surfaceId) };
}

export type ViewAction =
  | { name: 'answer'; decision: string; options: string[] }
  | { name: 'explain'; decision: string }
  | { name: 'refresh' };

/** The prompt a click sends, built here from the stored view (never from the request). */
export function actionMessage(view: SessionView, action: ViewAction): { userMessage: string; answer?: string } | { error: string } {
  if (action.name === 'refresh') return view.refreshPrompt ? { userMessage: view.refreshPrompt } : { error: 'this view has no refresh' };
  if (view.component !== 'Decisions') return { error: 'this view has no actions' };
  const item = (view.data as { items: DecisionItem[] }).items.find(d => d.id === action.decision);
  if (!item) return { error: `no decision ${action.decision} in this view` };
  if (action.name === 'explain') return { userMessage: `Explain decision ${item.id} ("${item.question}")` };
  if (item.options.length === 0) return { error: `decision ${item.id} is an action, it has no answers` };
  const keys = [...new Set(action.options)];
  if (keys.length === 0) return { error: 'option required' };
  if (keys.length > 1 && !item.multiple) return { error: `decision ${item.id} takes one answer` };
  const chosen: DecisionItem['options'] = [];
  // In the view's order, whatever order they were ticked in.
  for (const o of item.options) if (keys.includes(o.key)) chosen.push(o);
  const unknown = keys.find(k => !item.options.some(o => o.key === k));
  if (unknown !== undefined) return { error: `decision ${item.id} has no option ${unknown}` };
  const says = (o: DecisionItem['options'][number]) => (o.result ? `${o.label} (${o.result})` : o.label);
  return {
    userMessage: `Decision ${item.id} ("${item.question}"): ${chosen.map(o => o.key).join(', ')} — ${chosen.map(says).join('; ')}`,
    answer: chosen.map(o => o.key).join(','),
  };
}

/** Record an answer on the view. Returns the same list when nothing changes. */
export function recordAnswer(list: SessionView[], surfaceId: string, decision: string, option: string): SessionView[] {
  return list.map(v => (v.surfaceId === surfaceId && v.answered?.[decision] !== option
    ? { ...v, answered: { ...v.answered, [decision]: option } }
    : v));
}
