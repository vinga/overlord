import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { JiraIssueMeta, Pin, PinKind } from '../types';
import styles from './PinBar.module.css';
import { CopyUrl } from './CopyUrl';
import { SetTitleIcon } from './SetTitleIcon';
import jiraStyles from './JiraChips.module.css';
import { JiraTypeIcon } from './JiraTypeIcon';
import { JiraPeek } from './JiraHoverCard';
import { PrPeek } from './PrChips';
import { useJiraMeta } from '../hooks/useJiraMeta';
import { adoptJiraTicket } from '../lib/jiraAdopt';
import { ReadingDialog } from './ReadingDialog';

/** Jira key of a ticket pin — mirrors server `jiraKeyOfPin`. */
export function jiraKeyOf(pin: Pin): string | undefined {
  if (pin.kind !== 'ticket') return undefined;
  try {
    const u = new URL(pin.url);
    const m = u.pathname.match(/\/browse\/([A-Z][A-Z0-9_]*-\d+)/);
    if (m) return m[1];
    const sel = u.searchParams.get('selectedIssue');
    return sel && /^[A-Z][A-Z0-9_]*-\d+$/.test(sel) ? sel : undefined;
  } catch {
    return undefined;
  }
}

/** `https://github.com/o/r/pull/N…` → `o/r#n` (lowercased; GitHub refs are case-insensitive). */
function prRefOfUrl(url: string | undefined): string | undefined {
  const m = url?.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i);
  return m ? `${m[1]}#${m[2]}`.toLowerCase() : undefined;
}

/** Identity used to drop pins already shown elsewhere: `jira:KEY` or `pr:o/r#n`. */
export function pinRef(pin: Pin): string | undefined {
  const key = jiraKeyOf(pin);
  if (key) return `jira:${key}`;
  if (pin.kind === 'pr') {
    const ref = prRefOfUrl(pin.url);
    return ref ? `pr:${ref}` : undefined;
  }
  return undefined;
}

/** The refs a PinBar should leave out, joined into one string so it is a
 *  primitive prop. `prRefs` are `owner/repo#N`; `prUrl` a GitHub PR URL. */
export function hiddenPinRefs(jiraKeys?: string[], prRefs?: string[], prUrl?: string): string {
  const out: string[] = [];
  for (const k of jiraKeys ?? []) out.push(`jira:${k}`);
  for (const r of prRefs ?? []) out.push(`pr:${r.toLowerCase()}`);
  const fromUrl = prRefOfUrl(prUrl);
  if (fromUrl) out.push(`pr:${fromUrl}`);
  return out.join('\n');
}

/** Octicon-style 16px glyphs, filled with currentColor. */
export function KindIcon({ kind }: { kind: PinKind }) {
  const common = {
    className: styles.icon,
    width: 12,
    height: 12,
    viewBox: '0 0 16 16',
    fill: 'currentColor',
    'aria-hidden': true,
  } as const;
  switch (kind) {
    case 'text':
      return (
        <svg {...common}>
          <path d="M3 4.5A1.5 1.5 0 0 1 4.5 3h2A1.5 1.5 0 0 1 8 4.5v2a3.5 3.5 0 0 1-3.5 3.5.75.75 0 0 1 0-1.5 2 2 0 0 0 1.9-1.5H4.5A1.5 1.5 0 0 1 3 5.5zm6 0A1.5 1.5 0 0 1 10.5 3h2A1.5 1.5 0 0 1 14 4.5v2a3.5 3.5 0 0 1-3.5 3.5.75.75 0 0 1 0-1.5 2 2 0 0 0 1.9-1.5h-1.9A1.5 1.5 0 0 1 9 5.5z" />
        </svg>
      );
    case 'pr':
      return (
        <svg {...common}>
          <path d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z" />
        </svg>
      );
    case 'file':
      return (
        <svg {...common}>
          <path d="M2 1.75C2 .784 2.784 0 3.75 0h6.586c.464 0 .909.184 1.237.513l2.914 2.914c.329.328.513.773.513 1.237v9.586A1.75 1.75 0 0 1 13.25 16h-9.5A1.75 1.75 0 0 1 2 14.25Zm1.75-.25a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h9.5a.25.25 0 0 0 .25-.25V6h-2.75A1.75 1.75 0 0 1 9 4.25V1.5Zm6.75.062V4.25c0 .138.112.25.25.25h2.688l-.011-.013-2.914-2.914-.013-.011Z" />
        </svg>
      );
    case 'branch':
      return (
        <svg {...common}>
          <path d="M9.5 3.25a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.493 2.493 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25Zm-6 0a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Zm8.25-.75a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z" />
        </svg>
      );
    case 'ticket':
      return (
        <svg {...common}>
          <path d="M1.5 4.25c0-.966.784-1.75 1.75-1.75h9.5c.966 0 1.75.784 1.75 1.75v1.5a.75.75 0 0 1-.75.75 1.5 1.5 0 0 0 0 3 .75.75 0 0 1 .75.75v1.5a1.75 1.75 0 0 1-1.75 1.75h-9.5a1.75 1.75 0 0 1-1.75-1.75v-1.5a.75.75 0 0 1 .75-.75 1.5 1.5 0 0 0 0-3 .75.75 0 0 1-.75-.75Zm1.75-.25a.25.25 0 0 0-.25.25v.946a3.001 3.001 0 0 1 0 5.608v.946c0 .138.112.25.25.25h9.5a.25.25 0 0 0 .25-.25v-.946a3.001 3.001 0 0 1 0-5.608V4.25a.25.25 0 0 0-.25-.25Zm7.5 1.25v5.5a.75.75 0 0 1-1.5 0v-5.5a.75.75 0 0 1 1.5 0Z" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <path d="m7.775 3.275 1.25-1.25a3.5 3.5 0 1 1 4.95 4.95l-2.5 2.5a3.5 3.5 0 0 1-4.95 0 .751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018 1.998 1.998 0 0 0 2.83 0l2.5-2.5a2.002 2.002 0 0 0-2.83-2.83l-1.25 1.25a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042Zm-4.69 9.64a1.998 1.998 0 0 0 2.83 0l1.25-1.25a.751.751 0 0 1 1.042.018.751.751 0 0 1 .018 1.042l-1.25 1.25a3.5 3.5 0 1 1-4.95-4.95l2.5-2.5a3.5 3.5 0 0 1 4.95 0 .751.751 0 0 1-.018 1.042.751.751 0 0 1-1.042.018 1.998 1.998 0 0 0-2.83 0l-2.5 2.5a1.998 1.998 0 0 0 0 2.83Z" />
        </svg>
      );
  }
}

interface ChipProps {
  href: string;
  /** A Jira key: renders type badge + key + summary + status lozenge. */
  jiraKey?: string;
  jiraMeta?: JiraIssueMeta;
  /** Plain chips: the kind icon and label. Ticket chips: a custom summary
   *  that wins over the Jira title. */
  kind?: PinKind;
  label?: string;
  onRemove: () => void;
  removeLabel: string;
  /** Ticket chips: an icon names the session after the ticket (title + icon). */
  onAdopt?: () => void;
  /** A JiraHoverCard covers ticket chips: no native title tooltip. */
  hoverCard?: boolean;
  /** Session pins: copies this pin to the session's room (no button when absent). */
  onCopyToRoom?: () => Promise<boolean>;
  /** The room already holds this pin: the room icon stays lit, click does nothing. */
  inRoom?: boolean;
  /** Text pins: the pinned text (rendered as a quote, not a link). */
  text?: string;
  /** Text pins: full quote card (clamped, expandable) instead of a one-line chip. */
  multiline?: boolean;
  /** Text pins: saves edited text; resolves to an error message, or null. */
  onEdit?: (text: string) => Promise<string | null>;
}

const URL_RE = /https?:\/\/[^\s<>"'`)\]]+[^\s<>"'`)\].,;:!?]/g;

/** Text with its http(s) URLs as links that open in a new tab. */
function linkify(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const i = m.index ?? 0;
    if (i > last) out.push(text.slice(last, i));
    out.push(
      <a key={i} className={styles.quoteLink} href={m[0]} target="_blank" rel="noopener noreferrer"
        onClick={e => e.stopPropagation()}>{m[0]}</a>,
    );
    last = i + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** A pinned piece of text: a quote card in the context column (4 lines,
 *  click to expand, copy + ×), a one-line chip elsewhere. */
function TextPinChip({ text, label, onRemove, removeLabel, multiline, onCopyToRoom, inRoom, onEdit }: { text: string; label?: string; onRemove: () => void; removeLabel: string; multiline?: boolean; onCopyToRoom?: () => Promise<boolean>; inRoom?: boolean; onEdit?: (text: string) => Promise<string | null> }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const editable = multiline && !!onEdit;
  const copy = (e: React.MouseEvent) => {
    e.stopPropagation();
    void navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); });
  };
  const startEdit = (e?: React.SyntheticEvent) => {
    e?.stopPropagation();
    setOpen(false);
    setEditError(null);
    setDraft(text);
  };
  useEffect(() => {
    const el = editRef.current;
    if (draft !== null && el && document.activeElement !== el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [draft !== null]); // eslint-disable-line react-hooks/exhaustive-deps
  const cancelEdit = () => { setDraft(null); setEditError(null); };
  const save = async () => {
    if (draft === null || !onEdit || saving) return;
    const next = draft.trim();
    if (!next) { setEditError('Note cannot be empty'); return; }
    if (next === text.trim()) { cancelEdit(); return; }
    setSaving(true);
    const err = await onEdit(next);
    setSaving(false);
    if (err) setEditError(err); else cancelEdit();
  };
  if (draft !== null) {
    return (
      <span className={`${styles.chip} ${styles.chipText} ${styles.chipTextCard} ${styles.chipEditing}`} data-kind="text">
        <span className={styles.noteEditor}>
          <textarea
            ref={editRef}
            className={`${styles.noteInput} ${editError ? styles.inputError : ''}`}
            value={draft}
            rows={Math.min(10, Math.max(3, draft.split('\n').length))}
            aria-label="Edit note"
            aria-invalid={editError ? true : undefined}
            disabled={saving}
            onChange={e => { setDraft(e.target.value); if (editError) setEditError(null); }}
            onKeyDown={e => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void save(); }
              else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelEdit(); }
            }}
          />
          {editError && <span role="alert" className={styles.error}>{editError}</span>}
          <span className={styles.noteActions}>
            <span className={styles.noteHint}>⌘↵ save · Esc</span>
            <button type="button" className={styles.noteCancel} onClick={cancelEdit}>Cancel</button>
            <button type="button" className={styles.noteSave} disabled={saving || !draft.trim()} onClick={() => void save()}>Save</button>
          </span>
        </span>
      </span>
    );
  }
  return (
    <span className={`${styles.chip} ${styles.chipText} ${multiline ? styles.chipTextCard : ''} ${onCopyToRoom ? styles.hasRoom : ''} ${editable ? styles.hasEdit : ''}`} data-kind="text">
      {multiline ? (
        // A div, not a button: it holds real links. Click opens the full text in
        // the reading dialog (same as the plan); a link click just opens the link.
        <div
          role="button"
          tabIndex={0}
          className={styles.quote}
          onClick={() => setOpen(true)}
          onDoubleClick={editable ? startEdit : undefined}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(true); } }}
          title={editable ? 'Open · double-click to edit' : 'Open'}
        >
          {linkify(text)}
        </div>
      ) : (
        <span className={styles.link} title={text}>
          <KindIcon kind="text" />
          <span className={styles.label}>{label || text}</span>
        </span>
      )}
      {multiline && (
        <button type="button" className={styles.copy} onClick={copy} aria-label="Copy pinned text" title="Copy">
          {copied ? '✓' : '⧉'}
        </button>
      )}
      {editable && (
        <button type="button" className={styles.edit} onClick={startEdit} aria-label="Edit note" title="Edit">
          <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true" fill="currentColor">
            <path d="M11.013 1.427a1.75 1.75 0 0 1 2.474 0l1.086 1.086a1.75 1.75 0 0 1 0 2.474l-8.61 8.61c-.21.21-.47.364-.756.445l-3.251.93a.75.75 0 0 1-.927-.928l.929-3.25c.081-.286.235-.547.445-.758l8.61-8.61Zm1.414 1.06a.25.25 0 0 0-.354 0L10.811 3.75l1.439 1.44 1.263-1.263a.25.25 0 0 0 0-.354Zm-2.677 2.323L3.75 10.811a.249.249 0 0 0-.063.108l-.558 1.953 1.953-.558a.249.249 0 0 0 .108-.063l6-6Z" />
          </svg>
        </button>
      )}
      {onCopyToRoom && <ToRoomButton onCopy={onCopyToRoom} inRoom={inRoom} />}
      <button
        type="button"
        className={styles.remove}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); onRemove(); }}
        aria-label={removeLabel}
        title={removeLabel}
      >
        ×
      </button>
      {open && (
        <ReadingDialog title={label || 'Pinned text'} onClose={() => setOpen(false)}>
          <div className={styles.quoteFull}>{linkify(text)}</div>
          {editable && <button type="button" className={styles.dialogEdit} onClick={startEdit}>Edit note</button>}
        </ReadingDialog>
      )}
    </span>
  );
}

/** One chip: a Jira ticket (rich) or any other link. × calls `onRemove`. */
export function PinChip(props: ChipProps) {
  if (props.kind === 'text' && props.text !== undefined) {
    return <TextPinChip text={props.text} label={props.label} onRemove={props.onRemove} removeLabel={props.removeLabel} multiline={props.multiline} onCopyToRoom={props.onCopyToRoom} inRoom={props.inRoom} onEdit={props.onEdit} />;
  }
  return <LinkPinChip {...props} />;
}

/** Path and line of a `file:///abs/path#L19` pin. */
export function fileUrlTarget(href: string): { path: string; line?: string } | undefined {
  const m = /^file:\/\/(\/[^#?]*)(?:#L(\d+))?/.exec(href);
  if (!m) return undefined;
  let path = m[1];
  try { path = decodeURIComponent(path); } catch { /* keep raw */ }
  return { path, line: m[2] };
}

function LinkPinChip({ href, jiraKey, jiraMeta: m, kind = 'link', label, onRemove, removeLabel, onAdopt, hoverCard, onCopyToRoom, inRoom }: ChipProps) {
  const summary = jiraKey && label && label !== jiraKey ? label : m?.title;
  // A PR pin under a PrHoverCard gets the same peek icon as PR cards.
  const prMatch = hoverCard && kind === 'pr' ? href.match(/\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/) : null;
  const prRef = prMatch ? `${prMatch[1]}#${prMatch[2]}` : undefined;
  const file = kind === 'file' ? fileUrlTarget(href) : undefined;
  const tip = [jiraKey && [m?.type, m?.status].filter(Boolean).join(' · '), jiraKey ? summary : label, file?.path ?? href]
    .filter(Boolean).join('\n');
  return (
    <span className={`${styles.chip} ${jiraKey ? styles.chipJira : ''} ${onCopyToRoom ? styles.hasRoom : ''}`} data-kind={jiraKey ? 'ticket' : kind} data-jira-key={jiraKey} data-pr-ref={prRef}>
      {file ? (
        // Browsers block file:// from an http page: a file-path span opens it
        // in the file viewer (FilePathPopover's delegated click).
        <span className={styles.link} data-file-path={file.path} data-file-line={file.line} title={tip}>
          <KindIcon kind="file" />
          <span className={styles.label}>{label || file.path}</span>
        </span>
      ) : (
      <a className={styles.link} href={href} target="_blank" rel="noopener noreferrer"
        title={(jiraKey || prRef) && hoverCard ? undefined : tip}>
        {jiraKey ? (
          <>
            <JiraTypeIcon type={m?.type} />
            <span className={styles.key}>{jiraKey}</span>
            {hoverCard && <JiraPeek />}
            <CopyUrl url={href} />
            {onAdopt && <SetTitleIcon ticketKey={jiraKey} onSet={onAdopt} />}
            {summary && <span className={`${styles.label} ${styles.summary}`}>{summary}</span>}
            {m?.status && (
              <span className={jiraStyles.chipStatus} data-cat={m.statusCategory ?? 'unknown'}>{m.status}</span>
            )}
          </>
        ) : (
          <>
            <KindIcon kind={kind} />
            <span className={styles.label}>{label || href}</span>
            {prRef && <PrPeek />}
            {kind === 'pr' && <CopyUrl url={href} />}
          </>
        )}
      </a>
      )}
      {onCopyToRoom && <ToRoomButton onCopy={onCopyToRoom} inRoom={inRoom} />}
      <button
        type="button"
        className={styles.remove}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); onRemove(); }}
        aria-label={removeLabel}
        title={removeLabel}
      >
        ×
      </button>
    </span>
  );
}

/** "Copy to room": a house icon before ×. Lit when the room already has the pin. */
export function ToRoomButton({ onCopy, inRoom, className = styles.toRoom }: { onCopy: () => Promise<boolean>; inRoom?: boolean; className?: string }) {
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'error'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const label = state === 'error' ? 'Copy to room failed' : inRoom ? 'Already in this room' : 'Copy to room';
  const go = (e: React.SyntheticEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (inRoom || state === 'busy') return;
    setState('busy');
    void onCopy().then((ok) => {
      setState(ok ? 'done' : 'error');
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setState('idle'), 1500);
    });
  };
  // A span, not a button: ticket chips are links, and a button may not nest in one.
  return (
    <span
      role="button"
      tabIndex={0}
      className={className}
      data-in-room={inRoom || undefined}
      data-state={state}
      aria-label={label}
      title={label}
      onClick={go}
      onMouseDown={e => e.stopPropagation()}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') go(e); }}
    >
      {state === 'done' ? (
        <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" d="M3 8.5 6.5 12 13 4.5" /></svg>
      ) : (
        <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2 7.5 8 2.5l6 5M3.75 6.25v7.25h8.5V6.25M6.5 13.5v-4h3v4" />
        </svg>
      )}
    </span>
  );
}

/** Copies a session pin to a room: same URL (kind, title) or same text (text and TODO pins). */
export async function copyPinToRoom(pin: Pin, cwd: string): Promise<boolean> {
  const body = pin.kind === 'todo'
    ? { cwd, kind: 'todo', url: '', text: pin.text }
    : pin.kind === 'text'
    ? { cwd, kind: 'text', text: pin.text, ...(pin.title ? { title: pin.title } : {}) }
    : { cwd, url: pin.url, kind: pin.kind, ...(pin.title ? { title: pin.title } : {}) };
  try {
    const r = await fetch('/api/pins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return r.ok;
  } catch {
    return false;
  }
}

/** The room holds an equal pin: same URL, or the same text for a text pin. */
export function pinInRoom(pin: Pin, roomPins: Pin[] | undefined): boolean {
  return !!roomPins?.some(r => pin.kind === 'text' || pin.kind === 'todo'
    ? r.kind === pin.kind && r.text === pin.text
    : r.kind !== 'text' && r.kind !== 'todo' && r.url === pin.url);
}

/** Rewrite a text pin's text; resolves to an error message, or null. */
export async function editPinText(pinId: string, text: string, target: { overlordId?: string; cwd?: string }): Promise<string | null> {
  try {
    const r = await fetch(`/api/pins/${encodeURIComponent(pinId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...(target.overlordId !== undefined ? { overlordId: target.overlordId } : { cwd: target.cwd }), text }),
    });
    if (r.ok) return null;
    const body = await r.json().catch(() => null) as { error?: string } | null;
    return body?.error ?? `Failed (${r.status})`;
  } catch {
    return 'Network error';
  }
}

/** Unpin by id from a session or room. */
export function deletePin(pinId: string, target: { overlordId?: string; cwd?: string }): void {
  const q = target.overlordId !== undefined
    ? `overlordId=${encodeURIComponent(target.overlordId)}`
    : `cwd=${encodeURIComponent(target.cwd ?? '')}`;
  void fetch(`/api/pins/${encodeURIComponent(pinId)}?${q}`, { method: 'DELETE' }).catch(() => {});
}

/** "+" that turns into a URL input; POSTs a pin to the session (overlordId) or room (cwd).
 *  `allowNote` (session only): + first asks Link or Note; Note opens a textarea
 *  and pins the text (`kind: 'text'`). */
export function PinAdder({ overlordId, cwd, kind, jiraBaseUrl, allowNote = false }: {
  overlordId?: string; cwd?: string; kind?: 'ticket' | 'pr'; jiraBaseUrl?: string; allowNote?: boolean;
}) {
  const [mode, setMode] = useState<'closed' | 'choose' | 'link' | 'note'>('closed');
  const adding = mode === 'link';
  const [url, setUrl] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const chooseRef = useRef<HTMLButtonElement>(null);
  const targetKey = overlordId ?? cwd;
  const canNote = allowNote && overlordId !== undefined && !kind;
  const label = kind === 'ticket' ? 'Add ticket' : kind === 'pr' ? 'Add PR' : canNote ? 'Pin a link or a note' : 'Pin a link';
  const inputLabel = kind === 'ticket' ? 'Ticket key or URL' : kind === 'pr' ? 'PR URL or owner/repo#123' : 'Pin URL';

  // A different session/room — drop any half-typed draft.
  useEffect(() => {
    setMode('closed');
    setUrl('');
    setError(null);
  }, [targetKey]);

  useEffect(() => {
    if (mode === 'link') inputRef.current?.focus();
    else if (mode === 'note') noteRef.current?.focus();
    else if (mode === 'choose') chooseRef.current?.focus();
  }, [mode]);

  const cancel = () => {
    setMode('closed');
    setUrl('');
    setError(null);
  };

  const post = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch('/api/pins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...(overlordId !== undefined ? { overlordId } : { cwd }), ...body }),
      });
      if (!r.ok) {
        const res = await r.json().catch(() => null) as { error?: string } | null;
        setError(res?.error ?? `Failed (${r.status})`);
        return;
      }
      cancel();
    } catch {
      setError('Network error');
    } finally {
      setBusy(false);
    }
  };

  const submitNote = () => {
    const text = url.trim();
    if (!text || busy) return;
    void post({ kind: 'text', text });
  };

  const submit = async () => {
    const trimmed = url.trim();
    if (!trimmed || busy) return;
    let pinUrl = trimmed;
    if (kind === 'ticket' && /^[a-z][a-z0-9_]*-\d+$/i.test(trimmed)) {
      if (!jiraBaseUrl?.trim()) {
        setError('Paste the full ticket URL, or configure the Jira base URL to use a key.');
        return;
      }
      pinUrl = `${jiraBaseUrl.trim().replace(/\/+$/, '')}/browse/${trimmed.toUpperCase()}`;
    }
    if (kind === 'pr') {
      const ref = trimmed.match(/^([\w.-]+)\/([\w.-]+)#([1-9]\d*)$/);
      if (ref) pinUrl = `https://github.com/${ref[1]}/${ref[2]}/pull/${ref[3]}`;
    }
    await post({ url: pinUrl, ...(kind ? { kind } : {}) });
  };

  const escape = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
  };

  return (
    <>
      {mode === 'choose' ? (
        <span
          className={styles.choose}
          role="group"
          aria-label="Pin what"
          onKeyDown={escape}
          onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) cancel(); }}
        >
          <button ref={chooseRef} type="button" className={styles.chooseBtn} onClick={() => setMode('link')}>
            <KindIcon kind="link" />Link
          </button>
          <button type="button" className={styles.chooseBtn} onClick={() => setMode('note')}>
            <KindIcon kind="text" />Note
          </button>
        </span>
      ) : mode === 'note' ? (
        <span className={styles.noteEditor}>
          <textarea
            ref={noteRef}
            className={`${styles.noteInput} ${error ? styles.inputError : ''}`}
            value={url}
            rows={3}
            placeholder="Write a note…"
            aria-label="Note text"
            aria-invalid={error ? true : undefined}
            disabled={busy}
            onChange={(e) => { setUrl(e.target.value); if (error) setError(null); }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submitNote(); }
              else escape(e);
            }}
            onBlur={(e) => { if (!url.trim() && !e.currentTarget.parentElement?.contains(e.relatedTarget as Node | null)) cancel(); }}
          />
          <span className={styles.noteActions}>
            <span className={styles.noteHint}>⌘↵ save · Esc</span>
            <button type="button" className={styles.noteCancel} onClick={cancel}>Cancel</button>
            <button type="button" className={styles.noteSave} disabled={busy || !url.trim()} onClick={submitNote}>Save</button>
          </span>
        </span>
      ) : adding ? (
        <input
          ref={inputRef}
          className={`${styles.input} ${error ? styles.inputError : ''}`}
          value={url}
          placeholder={kind === 'ticket' ? 'ABC-123 or ticket URL…' : kind === 'pr' ? 'PR URL or owner/repo#123…' : 'Paste a URL…'}
          aria-label={inputLabel}
          aria-invalid={error ? true : undefined}
          disabled={busy}
          onChange={(e) => { setUrl(e.target.value); if (error) setError(null); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); void submit(); }
            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
          }}
          onBlur={() => { if (!url.trim()) cancel(); }}
        />
      ) : (
        <button
          type="button"
          className={styles.add}
          onClick={() => setMode(canNote ? 'choose' : 'link')}
          title={label}
          aria-label={label}
        >
          +
        </button>
      )}
      {error && <span role="alert" className={styles.error}>{error}</span>}
    </>
  );
}

/** Exactly one of overlordId / cwd. Primitives, not a target object, so the
 *  React.memo shallow compare holds across WebSocket ticks. */
type Props = {
  pins: Pin[] | undefined;
  /** From `hiddenPinRefs` — pins already shown elsewhere on screen. */
  hide?: string;
  /** Chips wrap their title over several lines instead of truncating, and the
   *  bar drops its side padding — for a card, not a header strip. */
  multiline?: boolean;
  /** Session whose title/icon a ticket chip's set-title icon sets. */
  adoptSessionId?: string;
  /** No trailing + (the caller shows its own adder, e.g. in a section heading). */
  hideAdder?: boolean;
  /** Ticket chips sit under a JiraHoverCard: drop their native tooltip. */
  hoverCard?: boolean;
  /** Session bars: the session's room, so each chip can be copied there. */
  roomCwd?: string;
  /** That room's pins, to light the icon of pins it already holds. */
  roomPins?: Pin[];
} & (
  | { overlordId: string; cwd?: undefined }
  | { cwd: string; overlordId?: undefined }
);

/** Links pinned to a room — one wrapping row of chips above the tab bar.
 *  Hidden when empty (the first pin is added via the CLI). The snapshot
 *  rebroadcasts after every change, so there is no local copy of the list. */
export const PinBar = React.memo(function PinBar({ pins: allPins, hide, multiline = false, adoptSessionId, hideAdder = false, hoverCard = false, overlordId, cwd, roomCwd, roomPins }: Props) {
  const pins = useMemo(() => {
    // TODO pins live in their own checklist (TodoList), never as chips.
    if (allPins?.some(p => p.kind === 'todo')) allPins = allPins.filter(p => p.kind !== 'todo');
    if (!allPins || !hide) return allPins;
    const hidden = new Set(hide.split('\n'));
    if (!allPins.some((p) => { const r = pinRef(p); return r !== undefined && hidden.has(r); })) return allPins;
    return allPins.filter((p) => { const r = pinRef(p); return r === undefined || !hidden.has(r); });
  }, [allPins, hide]);
  const jiraMeta = useJiraMeta();

  if (!pins || pins.length === 0) return null;

  return (
    <div className={`${styles.bar} ${multiline ? styles.multiline : ''}`}>
      <div className={styles.row}>
        {pins.map((pin) => {
          const key = jiraKeyOf(pin);
          return (
            <PinChip
              key={pin.id}
              href={pin.url}
              jiraKey={key}
              jiraMeta={key ? jiraMeta[key] : undefined}
              kind={pin.kind}
              label={pin.title}
              onRemove={() => deletePin(pin.id, { overlordId, cwd })}
              removeLabel={`Unpin ${pin.title || pin.url}`}
              text={pin.text}
              multiline={multiline}
              onEdit={pin.kind === 'text' ? (t) => editPinText(pin.id, t, { overlordId, cwd }) : undefined}
              hoverCard={hoverCard}
              onCopyToRoom={roomCwd !== undefined && overlordId !== undefined ? () => copyPinToRoom(pin, roomCwd) : undefined}
              inRoom={roomCwd !== undefined && pinInRoom(pin, roomPins)}
              onAdopt={key && adoptSessionId ? () => adoptJiraTicket(adoptSessionId, key, jiraMeta[key]) : undefined}
            />
          );
        })}
        {!hideAdder && <PinAdder overlordId={overlordId} cwd={cwd} />}
      </div>
    </div>
  );
});
