import type { Pin, PinKind } from '../types.js';

export const PIN_KINDS: readonly PinKind[] = ['ticket', 'pr', 'branch', 'link', 'file', 'text', 'todo'];
export const MAX_PINS = 30;
/** TODO pins have their own cap, apart from links. */
export const MAX_TODOS = 50;
export const MAX_TODO_TEXT = 300;
export const MAX_TEXT = 2000;
const MAX_URL = 2048;
const MAX_TITLE = 120;

export function isPinKind(v: unknown): v is PinKind {
  return typeof v === 'string' && (PIN_KINDS as readonly string[]).includes(v);
}

/** Kind + default title derived from the URL alone — no network. */
export function classifyPinUrl(raw: string): { kind: PinKind; title: string } {
  let u: URL;
  try { u = new URL(raw); } catch { return { kind: 'link', title: raw.slice(0, MAX_TITLE) }; }
  if (u.protocol === 'file:') {
    let name = u.pathname.split('/').filter(Boolean).pop() ?? '/';
    try { name = decodeURIComponent(name); } catch { /* keep raw */ }
    const line = /^#L(\d+)/.exec(u.hash)?.[1];
    return { kind: 'file', title: `${name}${line ? `:${line}` : ''}`.slice(0, MAX_TITLE) };
  }
  const parts = u.pathname.split('/').filter(Boolean).map(p => { try { return decodeURIComponent(p); } catch { return p; } });

  const jira = u.pathname.match(/\/browse\/([A-Z][A-Z0-9_]*-\d+)/);
  if (jira) return { kind: 'ticket', title: jira[1] };
  const selected = u.searchParams.get('selectedIssue');
  if (selected && /^[A-Z][A-Z0-9_]*-\d+$/.test(selected)) return { kind: 'ticket', title: selected };

  if (u.hostname === 'github.com' && parts.length >= 4) {
    const [, repo, section, rest] = parts;
    if (section === 'pull' && /^\d+$/.test(rest)) return { kind: 'pr', title: `${repo}#${rest}` };
    if (section === 'tree') return { kind: 'branch', title: parts.slice(3).join('/') };
    if (section === 'issues' && /^\d+$/.test(rest)) return { kind: 'ticket', title: `${repo}#${rest}` };
  }

  const path = parts.length ? `/${parts.slice(-2).join('/')}` : '';
  return { kind: 'link', title: `${u.hostname.replace(/^www\./, '')}${path}`.slice(0, MAX_TITLE) };
}

/** Jira issue key a ticket pin points at (`/browse/KEY-N` or `?selectedIssue=`), else undefined. */
export function jiraKeyOfPin(pin: Pin): string | undefined {
  if (pin.kind !== 'ticket') return undefined;
  let u: URL;
  try { u = new URL(pin.url); } catch { return undefined; }
  const m = u.pathname.match(/\/browse\/([A-Z][A-Z0-9_]*-\d+)/);
  if (m) return m[1];
  const sel = u.searchParams.get('selectedIssue');
  return sel && /^[A-Z][A-Z0-9_]*-\d+$/.test(sel) ? sel : undefined;
}

/** `owner/repo#N` of a PR pin (`github.com/o/r/pull/N`), else undefined. */
export function prRefOfPin(pin: Pin): string | undefined {
  if (pin.kind !== 'pr') return undefined;
  const m = pin.url.match(/^https?:\/\/github\.com\/([^/?#]+\/[^/?#]+)\/pull\/(\d+)/i);
  return m ? `${m[1]}#${m[2]}` : undefined;
}

/** Ticket keys the user pinned: ticket pins first, then the legacy
 *  `jiraKeysPinned` (inline `+` from before pins existed). Feeds mergeJiraKeys. */
export function pinnedJiraKeys(rec: { pins?: Pin[]; jiraKeysPinned?: string[] } | undefined): string[] | undefined {
  const out: string[] = [];
  for (const p of rec?.pins ?? []) { const k = jiraKeyOfPin(p); if (k && !out.includes(k)) out.push(k); }
  for (const k of rec?.jiraKeysPinned ?? []) if (!out.includes(k)) out.push(k);
  return out.length ? out : undefined;
}

/** PR refs the user pinned: PR pins first, then the legacy `prRefsPinned`. Feeds mergePrRefs. */
export function pinnedPrRefs(rec: { pins?: Pin[]; prRefsPinned?: string[] } | undefined): string[] | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (r: string) => { const k = r.toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(r); } };
  for (const p of rec?.pins ?? []) { const r = prRefOfPin(p); if (r) add(r); }
  for (const r of rec?.prRefsPinned ?? []) add(r);
  return out.length ? out : undefined;
}

/** Pins with that Jira key (ticket) or PR ref (case-insensitive) removed;
 *  undefined when nothing matched. */
export function withoutPinsFor(
  list: readonly Pin[] | undefined,
  match: { jiraKey?: string; prRef?: string },
): Pin[] | undefined {
  const pr = match.prRef?.toLowerCase();
  const next = (list ?? []).filter(p => !(
    (match.jiraKey && jiraKeyOfPin(p) === match.jiraKey)
    || (pr && prRefOfPin(p)?.toLowerCase() === pr)
  ));
  return next.length === (list ?? []).length ? undefined : next;
}

/** Move the pin with `url` to the front, adding it when missing. */
export function frontPin(
  list: readonly Pin[] | undefined,
  input: { url: string; title: string; kind: PinKind; text?: string },
  now = Date.now(),
): Pin[] {
  const pins = [...(list ?? [])];
  const i = pins.findIndex(p => p.url === input.url);
  const pin = i >= 0 ? pins.splice(i, 1)[0] : { id: newPinId(now), ...input, createdAt: now };
  // The cap is on links only: TODOs (and step groups) have their own.
  let links = 0;
  return [pin, ...pins].filter(p => p.kind === 'todo' || links++ < MAX_PINS);
}

export interface PinInput { url: unknown; title?: unknown; kind?: unknown; text?: unknown; owner?: unknown }
export type TodoOwner = 'user' | 'agent';
export const isTodoOwner = (v: unknown): v is TodoOwner => v === 'user' || v === 'agent';

type ValidPin = { url: string; title: string; kind: PinKind; text?: string; owner?: TodoOwner };

/** Validate raw input; returns the normalized fields or an error string.
 *  `kind: 'text'` pins a piece of text instead of a URL (url becomes ''). */
export function validatePinInput(input: PinInput): ValidPin | { error: string } {
  const { url, title, kind, text, owner } = input;
  if (kind === 'todo') {
    if (typeof text !== 'string' || !text.trim()) return { error: 'text required' };
    const t = text.trim().replace(/\s*\n\s*/g, ' ');
    if (t.length > MAX_TODO_TEXT) return { error: `text longer than ${MAX_TODO_TEXT}` };
    if (t.includes('\0')) return { error: 'text must not contain NUL' };
    if (owner !== undefined && owner !== null && !isTodoOwner(owner)) return { error: 'owner must be user or agent' };
    return { url: '', title: t.slice(0, MAX_TITLE), kind: 'todo', text: t, owner: owner === 'agent' ? 'agent' : 'user' };
  }
  if (kind === 'text') {
    if (typeof text !== 'string' || !text.trim()) return { error: 'text required' };
    const t = text.trim();
    if (t.length > MAX_TEXT) return { error: `text longer than ${MAX_TEXT}` };
    if (t.includes('\0')) return { error: 'text must not contain NUL' };
    const firstLine = t.split('\n').map(l => l.trim()).find(Boolean) ?? t;
    return { url: '', title: firstLine.slice(0, MAX_TITLE), kind: 'text', text: t };
  }
  if (typeof url !== 'string' || !url.trim()) return { error: 'url required' };
  // A bare absolute path pins as a file:// link.
  const trimmed = url.trim().startsWith('/') ? `file://${encodeURI(url.trim())}` : url.trim();
  if (trimmed.length > MAX_URL) return { error: `url longer than ${MAX_URL}` };
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { return { error: 'url is not valid' }; }
  if (parsed.protocol === 'file:') {
    if (parsed.host || !parsed.pathname.startsWith('/')) return { error: 'file url must be file:///absolute/path' };
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { error: 'url must be http(s) or file:///path' };
  if (title !== undefined && title !== null && typeof title !== 'string') return { error: 'title must be a string' };
  if (kind !== undefined && kind !== null && !isPinKind(kind)) return { error: `kind must be one of: ${PIN_KINDS.join(', ')}` };
  const derived = classifyPinUrl(trimmed);
  const t = typeof title === 'string' && title.trim() ? title.trim().slice(0, MAX_TITLE) : derived.title;
  const k = parsed.protocol === 'file:' ? 'file' : isPinKind(kind) ? kind : derived.kind;
  return { url: trimmed, title: t, kind: k };
}

function newPinId(now: number): string {
  return `pin-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export type PinLevel = 'room' | 'session';

/** Where a new pin goes when nobody named a level: links, files and notes are
 *  for every session in the room; tickets, PRs, branches and TODOs are one
 *  session's work. */
export function defaultPinLevel(kind: PinKind): PinLevel {
  return kind === 'link' || kind === 'file' || kind === 'text' ? 'room' : 'session';
}

/** The pin equal to `input`: same kind and text for notes and TODOs, same URL
 *  for links. A step-group item never counts — its script owns it. */
export function findSamePin(
  list: readonly Pin[] | undefined,
  input: { url: string; kind: PinKind; text?: string },
): Pin | undefined {
  return input.kind === 'text' || input.kind === 'todo'
    ? list?.find(p => p.kind === input.kind && p.text === input.text && p.group === undefined)
    : list?.find(p => p.kind !== 'text' && p.kind !== 'todo' && p.url === input.url);
}

/** Why one more pin of `kind` does not fit, or undefined. */
function capError(pins: readonly Pin[], kind: PinKind): string | undefined {
  if (kind === 'todo') return pins.filter(p => p.kind === 'todo' && p.group === undefined).length >= MAX_TODOS ? `at most ${MAX_TODOS} TODOs` : undefined;
  return pins.filter(p => p.kind !== 'todo').length >= MAX_PINS ? `at most ${MAX_PINS} pins` : undefined;
}

/** Move a pin from one list to another with everything it carries (title, text,
 *  done, owner). An equal pin already there is replaced in place, keeping its id. */
export function movePin(
  source: readonly Pin[] | undefined,
  target: readonly Pin[] | undefined,
  pinId: string,
): { source: Pin[]; target: Pin[]; pin: Pin } | { status: 400 | 404 | 409; error: string } {
  const found = source?.find(p => p.id === pinId);
  if (!found) return { status: 404, error: 'pin not found' };
  if (found.group !== undefined) return { status: 409, error: `managed by group ${found.group} — a step group stays in its session` };
  const next = [...(target ?? [])];
  const same = findSamePin(next, found);
  const pin: Pin = same ? { ...found, id: same.id, createdAt: Math.min(same.createdAt, found.createdAt) } : found;
  if (same) next[next.indexOf(same)] = pin;
  else {
    const full = capError(next, found.kind);
    if (full) return { status: 409, error: `no space there: ${full}` };
    next.push(pin);
  }
  return { source: source!.filter(p => p.id !== pinId), target: next, pin };
}

/** Add or update (same url) a pin. Returns the new list and the pin, or an error at the cap. */
export function upsertPin(
  list: readonly Pin[] | undefined,
  input: ValidPin,
  now = Date.now(),
): { pins: Pin[]; pin: Pin } | { error: string } {
  const pins = [...(list ?? [])];
  const byText = input.kind === 'text' || input.kind === 'todo';
  const same = findSamePin(pins, input);
  if (same) {
    const pin = { ...same, title: input.title, kind: input.kind };
    pins[pins.indexOf(same)] = pin;
    return { pins, pin };
  }
  const full = capError(pins, input.kind);
  if (full) return { error: full };
  const pin: Pin = { id: newPinId(now), url: input.url, title: input.title, kind: input.kind, createdAt: now };
  if (byText) pin.text = input.text;
  if (input.kind === 'todo' && input.owner === 'agent') pin.owner = 'agent';
  pins.push(pin);
  return { pins, pin };
}

/** Check or uncheck a TODO pin. undefined when no TODO has that id. */
export function setPinDone(
  list: readonly Pin[] | undefined,
  pinId: string,
  done: boolean,
  by: 'user' | 'agent' = 'user',
  now = Date.now(),
): { pins: Pin[]; pin: Pin } | undefined {
  const pins = [...(list ?? [])];
  const i = pins.findIndex(p => p.id === pinId && p.kind === 'todo');
  if (i < 0) return undefined;
  const { done: _d, doneAt: _a, doneBy: _b, ...rest } = pins[i];
  const pin: Pin = done ? { ...rest, done: true, doneAt: now, doneBy: by } : rest;
  pins[i] = pin;
  return { pins, pin };
}

/** Hand a TODO pin to the user or the agent. undefined when no TODO has that id. */
export function setPinOwner(
  list: readonly Pin[] | undefined,
  pinId: string,
  owner: TodoOwner,
): { pins: Pin[]; pin: Pin } | undefined {
  const pins = [...(list ?? [])];
  const i = pins.findIndex(p => p.id === pinId && p.kind === 'todo');
  if (i < 0) return undefined;
  const { owner: _o, ...rest } = pins[i];
  const pin: Pin = owner === 'agent' ? { ...rest, owner } : rest;
  pins[i] = pin;
  return { pins, pin };
}

/** Rewrite a text pin's text (title follows its first line). Undefined when
 *  no text pin has that id; `{ error }` when the text is invalid. */
export function setPinText(
  list: readonly Pin[] | undefined,
  pinId: string,
  text: unknown,
): { pins: Pin[]; pin: Pin } | { error: string } | undefined {
  const pins = [...(list ?? [])];
  const i = pins.findIndex(p => p.id === pinId && p.kind === 'text');
  if (i < 0) return undefined;
  const v = validatePinInput({ url: '', kind: 'text', text });
  if ('error' in v) return v;
  const pin: Pin = { ...pins[i], title: v.title, text: v.text };
  pins[i] = pin;
  return { pins, pin };
}

export function removePin(list: readonly Pin[] | undefined, pinId: string): Pin[] | undefined {
  const pins = list ?? [];
  const next = pins.filter(p => p.id !== pinId);
  return next.length === pins.length ? undefined : next;
}

/** Load-time sanitizer for pins read from disk. */
export function sanitizePins(v: unknown): Pin[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((p): p is Pin =>
    !!p && typeof p === 'object'
    && typeof (p as Pin).id === 'string' && typeof (p as Pin).url === 'string'
    && typeof (p as Pin).title === 'string' && isPinKind((p as Pin).kind)
    && typeof (p as Pin).createdAt === 'number'
    && (((p as Pin).kind !== 'text' && (p as Pin).kind !== 'todo') || typeof (p as Pin).text === 'string'))
    .map(p => (p.owner === undefined || p.owner === 'agent' ? p : (({ owner: _o, ...rest }) => rest)(p)));
  return out.length ? out : undefined;
}

// ── Step groups: a script's checklist as read-only agent TODOs ──────────────
export const MAX_GROUP_ITEMS = 60;
export const MAX_TODO_GROUPS = 5;
const MAX_GROUP_TITLE = 60;
const MAX_STEP_TITLE = 200;
const MAX_STEP_NOTE = 300;

export type StepStatus = 'open' | 'done' | 'skipped';
export interface TodoGroupInput {
  group: string;
  title: string;
  items: Array<{ id: string; title: string; status: StepStatus; note?: string }>;
}

const oneLine = (s: string) => s.trim().replace(/\s*\n\s*/g, ' ');

/** Validate a PUT /api/todos/group body. Over-long titles and notes are cut,
 *  not refused: the caller is a fire-and-forget script. */
export function validateTodoGroupInput(raw: { group?: unknown; title?: unknown; items?: unknown }): TodoGroupInput | { error: string } {
  const { group, title, items } = raw;
  if (typeof group !== 'string' || !/^[\w.-]{1,40}$/.test(group)) return { error: 'group must match [\\w.-]{1,40}' };
  if (title !== undefined && title !== null && typeof title !== 'string') return { error: 'title must be a string' };
  if (!Array.isArray(items)) return { error: 'items must be an array' };
  if (items.length > MAX_GROUP_ITEMS) return { error: `at most ${MAX_GROUP_ITEMS} items` };
  const seen = new Set<string>();
  const out: TodoGroupInput['items'] = [];
  for (const it of items as Array<Record<string, unknown> | null>) {
    if (!it || typeof it !== 'object') return { error: 'each item must be an object' };
    const id = typeof it.id === 'number' ? String(it.id) : it.id;
    if (typeof id !== 'string' || !/^[\w.-]{1,20}$/.test(id)) return { error: 'item id must match [\\w.-]{1,20}' };
    if (seen.has(id)) return { error: `duplicate item id ${id}` };
    seen.add(id);
    if (typeof it.title !== 'string' || !it.title.trim()) return { error: `item ${id}: title required` };
    if (it.status !== 'open' && it.status !== 'done' && it.status !== 'skipped') return { error: `item ${id}: status must be open, done or skipped` };
    if (it.note !== undefined && it.note !== null && typeof it.note !== 'string') return { error: `item ${id}: note must be a string` };
    const note = typeof it.note === 'string' ? oneLine(it.note).slice(0, MAX_STEP_NOTE) : '';
    out.push({ id, title: oneLine(it.title).slice(0, MAX_STEP_TITLE), status: it.status, ...(note ? { note } : {}) });
  }
  const label = typeof title === 'string' && title.trim() ? oneLine(title).slice(0, MAX_GROUP_TITLE) : group;
  return { group, title: label, items: out };
}

/** The group a pin belongs to, when it is a step — such a pin is read-only
 *  outside replaceTodoGroup. */
export function groupOfPin(list: readonly Pin[] | undefined, pinId: string): string | undefined {
  return (list ?? []).find(p => p.id === pinId)?.group;
}

/** Replace one group's steps wholesale (empty `items` removes the group). The
 *  group keeps its place in the list; an unchanged step keeps its timestamps. */
export function replaceTodoGroup(
  list: readonly Pin[] | undefined,
  input: TodoGroupInput,
  now = Date.now(),
): { pins: Pin[] } | { error: string } {
  const pins = [...(list ?? [])];
  const prev = new Map(pins.filter(p => p.group === input.group).map(p => [p.id, p]));
  if (prev.size === 0 && input.items.length > 0
    && new Set(pins.map(p => p.group).filter(g => g !== undefined)).size >= MAX_TODO_GROUPS) {
    return { error: `at most ${MAX_TODO_GROUPS} step groups` };
  }
  const steps = input.items.map((it): Pin => {
    const id = `grp-${input.group}-${it.id}`;
    const old = prev.get(id);
    const text = `${it.id} ${it.title}`;
    return {
      id, url: '', title: text.slice(0, MAX_TITLE), kind: 'todo', text, owner: 'agent',
      group: input.group, groupTitle: input.title,
      ...(it.status === 'done' ? { done: true, doneAt: old?.done ? old.doneAt ?? now : now, doneBy: 'agent' as const } : {}),
      ...(it.status === 'skipped' ? { skipped: true } : {}),
      ...(it.note ? { note: it.note } : {}),
      createdAt: old?.createdAt ?? now,
    };
  });
  const at = pins.findIndex(p => p.group === input.group);
  const rest = pins.filter(p => p.group !== input.group);
  const insertAt = at < 0 ? rest.length : pins.slice(0, at).filter(p => p.group !== input.group).length;
  rest.splice(insertAt, 0, ...steps);
  return { pins: rest };
}
