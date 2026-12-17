import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionView } from '../../types';
import { fetchedAgo } from '../GitSyncStatus';
import { renderMarkdown } from '../../lib/renderMarkdown';
import { clickedAskPrompt } from '../../lib/askLink';
import { VIEW_FOCUS_EVENT } from '../../lib/viewMarker';
import { STAGE_ICON, decisionsOf, orderViews, removeView, requestViewAction, stagesOf, viewSummary } from './viewModel';
import styles from './ViewStack.module.css';

type Variant = 'desktop' | 'mobile';
/** Sends a prompt to the session; false = not sent (e.g. session closed). */
type Send = (text: string) => boolean | void;

const OPEN_KEY = 'overlord.viewsOpen';
function readOpen(): Record<string, boolean> {
  try { return JSON.parse(localStorage.getItem(OPEN_KEY) ?? '{}') as Record<string, boolean>; } catch { return {}; }
}

const DecisionsView = React.memo(function DecisionsView({ view, overlordId, onSend }: { view: SessionView; overlordId: string; onSend?: Send }) {
  const items = decisionsOf(view);
  // Shown at once on click; the server's `answered` confirms it on the next snapshot.
  const [pending, setPending] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<string | null>(null);
  const act = useCallback(async (name: 'answer' | 'explain', decision: string, option?: string) => {
    if (!onSend) return;
    setFailed(null);
    if (name === 'answer' && option) setPending(p => ({ ...p, [decision]: option }));
    const result = await requestViewAction(overlordId, view.surfaceId, name, { decision, option });
    const sent = result ? onSend(result.userMessage) !== false : false;
    if (!sent) {
      setPending(p => { const { [decision]: _dropped, ...rest } = p; return rest; });
      setFailed(decision);
    }
  }, [onSend, overlordId, view.surfaceId]);
  return (
    <div className={styles.decisions}>
      {items.map(d => {
        const answer = view.answered?.[d.id] ?? pending[d.id];
        return (
          <div key={d.id} className={styles.decision} data-decision={d.id}>
            <div className={styles.question}><span className={styles.num}>{d.id}</span>{d.question}</div>
            {d.context && <div className={styles.context}>{d.context}</div>}
            <div className={styles.options}>
              {d.options.map(o => (
                <button
                  key={o.key}
                  type="button"
                  className={`${styles.option} ${d.pick === o.key ? styles.pick : ''} ${answer === o.key ? styles.sent : ''}`}
                  disabled={!onSend || answer !== undefined}
                  onClick={() => act('answer', d.id, o.key)}
                  data-option={o.key}
                  title={answer === o.key ? 'Sent' : `Send: decision ${d.id}, ${o.key}`}
                >
                  <b>{o.key}</b><span className={styles.optionLabel}>{o.label}</span>
                  {answer === o.key ? <span className={styles.tag}>sent</span> : d.pick === o.key && <span className={styles.tag}>recommended</span>}
                </button>
              ))}
            </div>
            {onSend && <button type="button" className={styles.explain} onClick={() => act('explain', d.id)} data-explain>💡 explain</button>}
            {failed === d.id && <div className={styles.failed} data-failed>Not sent. Try again.</div>}
          </div>
        );
      })}
    </div>
  );
});

const StagesView = React.memo(function StagesView({ view }: { view: SessionView }) {
  return (
    <div className={styles.stages}>
      {stagesOf(view).map(s => (
        <div key={s.name} className={`${styles.stage} ${styles[`stage_${s.state}`] ?? ''}`} data-stage={s.name} data-state={s.state}>
          <span aria-hidden="true">{STAGE_ICON[s.state]}</span><span>{s.name}</span>
        </div>
      ))}
    </div>
  );
});

const MarkdownView = React.memo(function MarkdownView({ view, onSend }: { view: SessionView; onSend?: Send }) {
  const html = useMemo(() => renderMarkdown(view.data.markdown ?? ''), [view.data.markdown]);
  const onClick = useCallback((e: React.MouseEvent) => {
    const prompt = clickedAskPrompt(e.target);
    if (!prompt || !onSend) return;
    e.preventDefault();
    if (onSend(prompt) !== false) (e.target as HTMLElement).closest('.askLink')?.classList.add('askLinkUsed');
  }, [onSend]);
  return <div className={styles.markdown} data-ask-scope="" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
});

const ViewCard = React.memo(function ViewCard({ view, overlordId, open, onToggle, onSend, variant, now }: {
  view: SessionView; overlordId: string; open: boolean; onToggle: (id: string) => void; onSend?: Send; variant: Variant; now: number;
}) {
  const ref = useRef<HTMLElement>(null);
  const summary = useMemo(() => viewSummary(view), [view]);
  return (
    <section
      ref={ref}
      className={`${styles.card} ${view.attention ? styles.attention : ''} ${variant === 'mobile' ? styles.mobile : ''}`}
      data-view-card={view.surfaceId}
      data-open={open}
    >
      <div className={styles.head}>
        <button type="button" className={styles.toggle} onClick={() => onToggle(view.surfaceId)} aria-expanded={open}>
          <span className={styles.chevron} aria-hidden="true">{open ? '▾' : '▸'}</span>
          <span className={styles.title}>{view.attention && <span className={styles.dot} aria-label="waits on you" />}{view.title}</span>
          <span className={styles.summary}>{summary}</span>
        </button>
        <button type="button" className={styles.remove} onClick={() => removeView(overlordId, view.surfaceId)} title="Remove this view" aria-label={`Remove view ${view.title}`}>×</button>
      </div>
      {open && (
        <div className={styles.body}>
          {view.component === 'Decisions' && <DecisionsView view={view} overlordId={overlordId} onSend={onSend} />}
          {view.component === 'Stages' && <StagesView view={view} />}
          {view.component === 'Markdown' && <MarkdownView view={view} onSend={onSend} />}
          <div className={styles.age} title={new Date(view.updatedAt).toLocaleString()}>updated {fetchedAgo(view.updatedAt, now)}</div>
        </div>
      )}
    </section>
  );
});

/** The session's pinned views: one collapsible card each, the ones that wait
 *  on the user first. Renders nothing without views. */
export const ViewStack = React.memo(function ViewStack({ views, overlordId, onSend, variant = 'desktop', headClassName }: {
  views: readonly SessionView[] | undefined;
  overlordId: string | undefined;
  onSend?: Send;
  variant?: Variant;
  headClassName?: string;
}) {
  const [openMap, setOpenMap] = useState<Record<string, boolean>>(readOpen);
  const [now, setNow] = useState(() => Date.now());
  const ordered = useMemo(() => orderViews(views ?? []), [views]);
  const key = useCallback((id: string) => `${overlordId}:${id}`, [overlordId]);
  const setOpen = useCallback((id: string, value: boolean | ((prev: boolean) => boolean)) => {
    setOpenMap(m => {
      const next = { ...m, [key(id)]: typeof value === 'function' ? value(!!m[key(id)]) : value };
      try { localStorage.setItem(OPEN_KEY, JSON.stringify(next)); } catch { /* private mode */ }
      return next;
    });
  }, [key]);
  const toggle = useCallback((id: string) => setOpen(id, prev => !prev), [setOpen]);

  useEffect(() => {
    if (!ordered.length) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, [ordered]);

  // A stub's "show" in the conversation: open the view and bring it into sight.
  useEffect(() => {
    const onFocus = (e: Event) => {
      const id = (e as CustomEvent<{ surfaceId?: string }>).detail?.surfaceId;
      if (!id) return;
      setOpen(id, true);
      requestAnimationFrame(() => document.querySelector(`[data-view-card="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    };
    window.addEventListener(VIEW_FOCUS_EVENT, onFocus);
    return () => window.removeEventListener(VIEW_FOCUS_EVENT, onFocus);
  }, [setOpen]);

  if (!overlordId || ordered.length === 0) return null;
  return (
    <div className={styles.stack} data-view-stack>
      <h3 className={headClassName ?? styles.heading}>Views</h3>
      {ordered.map(v => (
        <ViewCard key={v.surfaceId} view={v} overlordId={overlordId} open={!!openMap[key(v.surfaceId)]} onToggle={toggle} onSend={onSend} variant={variant} now={now} />
      ))}
    </div>
  );
});
