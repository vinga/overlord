import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { BackgroundProgress, SessionView } from '../../types';
import { fetchedAgo } from '../GitSyncStatus';
import { renderMarkdown } from '../../lib/renderMarkdown';
import { clickedAskPrompt } from '../../lib/askLink';
import { VIEW_FOCUS_EVENT } from '../../lib/viewMarker';
import { ProgressList, dockSummary, useDockLists, type DockLists } from '../ProgressCard';
import { StepList, groupSteps, stepsSummary, type StepPin } from '../TodoGroup';
import { removeStepGroup } from '../TodoList';
import { BACKGROUND_VIEW_ID, STAGE_ICON, decisionsOf, optionLayout, orderViews, removeView, requestViewAction, stagesOf, stepsViewId, viewSummary } from './viewModel';
import { DiffView } from './DiffView';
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
  // Multiple choice: what is ticked and not sent yet.
  const [ticked, setTicked] = useState<Record<string, string[]>>({});
  const [failed, setFailed] = useState<string | null>(null);
  const act = useCallback(async (name: 'answer' | 'explain', decision: string, options?: string[]) => {
    if (!onSend) return;
    setFailed(null);
    if (name === 'answer' && options?.length) setPending(p => ({ ...p, [decision]: options.join(',') }));
    const result = await requestViewAction(overlordId, view.surfaceId, name, { decision, options });
    const sent = result ? onSend(result.userMessage) !== false : false;
    if (!sent) {
      setPending(p => { const { [decision]: _dropped, ...rest } = p; return rest; });
      setFailed(decision);
    }
  }, [onSend, overlordId, view.surfaceId]);
  const tick = useCallback((decision: string, key: string) => {
    setTicked(t => {
      const cur = t[decision] ?? [];
      return { ...t, [decision]: cur.includes(key) ? cur.filter(k => k !== key) : [...cur, key] };
    });
  }, []);
  return (
    <div className={styles.decisions}>
      {items.map((d, i) => {
        const answer = view.answered?.[d.id] ?? pending[d.id];
        const answeredKeys = answer?.split(',') ?? [];
        const chosen = ticked[d.id] ?? [];
        const layout = optionLayout(d);
        const pickKeys = d.pick?.split(',') ?? [];
        return (
          <div key={d.id} className={styles.decision} data-decision={d.id}>
            <div className={styles.question}>
              <span className={styles.num}>{i + 1}</span>{d.question}
              {onSend && d.options.length > 0 && (
                <button type="button" className={styles.explain} onClick={() => act('explain', d.id)} data-explain title="Ask the agent to explain this question" aria-label={`Explain: ${d.question}`}>💡 explain</button>
              )}
            </div>
            {d.found && <div className={styles.found}>{d.found}</div>}
            {d.context && <div className={styles.context}>{d.context}</div>}
            {d.options.length === 0 && <div className={styles.where} data-action>→ {d.where ?? 'outside the chat'}</div>}
            {d.options.length > 0 && (
              <div className={`${styles.options} ${layout === 'inline' ? styles.optionsInline : ''}`} data-layout={layout} role={d.multiple ? 'group' : undefined}>
                {d.options.map(o => {
                  const sent = answeredKeys.includes(o.key);
                  const on = d.multiple && chosen.includes(o.key);
                  const picked = pickKeys.includes(o.key);
                  return (
                    <button
                      key={o.key}
                      type="button"
                      className={`${styles.option} ${picked ? styles.pick : ''} ${sent ? styles.sent : ''} ${on ? styles.ticked : ''}`}
                      disabled={!onSend || answer !== undefined}
                      onClick={() => (d.multiple ? tick(d.id, o.key) : act('answer', d.id, [o.key]))}
                      data-option={o.key}
                      aria-pressed={d.multiple ? on || sent : undefined}
                      title={[sent ? 'Sent' : d.multiple ? 'Tick, then Send' : `Send: ${o.label}`, picked ? 'recommended' : '', o.result ?? ''].filter(Boolean).join(' · ')}
                    >
                      {d.multiple && <span className={styles.box} aria-hidden="true">{on || sent ? '☑' : '☐'}</span>}
                      <b>{o.key}</b>
                      <span className={styles.optionLabel}>{o.label}{o.result && layout === 'stacked' && <span className={styles.result}>{o.result}</span>}</span>
                      {sent ? <span className={styles.tag} aria-label="sent">✓</span> : picked && <span className={styles.tag} aria-label="recommended">★</span>}
                    </button>
                  );
                })}
                {d.multiple && onSend && answer === undefined && (
                  <button type="button" className={styles.send} disabled={chosen.length === 0} onClick={() => act('answer', d.id, chosen)} data-send>
                    Send{chosen.length > 0 ? ` ${chosen.length}` : ''}
                  </button>
                )}
              </div>
            )}
            {pickKeys.length > 0 && answer === undefined && (
              <div className={styles.pickWhy} data-pick-why>★ Pick <b>{pickKeys.join(', ')}</b>{d.pickWhy ? ` — ${d.pickWhy}` : ''}</div>
            )}
            {failed === d.id && <div className={styles.failed} data-failed>Not sent. Try again.</div>}
          </div>
        );
      })}
    </div>
  );
});

const StagesView = React.memo(function StagesView({ view }: { view: SessionView }) {
  const { link, note } = view.data;
  return (
    <>
      {link && <a className={styles.stagesLink} href={link.url} target="_blank" rel="noreferrer noopener">{link.label}</a>}
      <div className={styles.stages}>
        {stagesOf(view).map(s => (
          <div key={s.name} className={`${styles.stage} ${styles[`stage_${s.state}`] ?? ''}`} data-stage={s.name} data-state={s.state}>
            <span aria-hidden="true">{STAGE_ICON[s.state]}</span><span>{s.name}</span>
          </div>
        ))}
      </div>
      {note && <div className={styles.stagesNote} data-stages-note>{note}</div>}
    </>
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

/** The frame every card shares: a one-line head that folds the body. */
function CardShell({ id, title, summary, attention, open, onToggle, onRemove, removeLabel, onRefresh, variant, children }: {
  id: string; title: string; summary: string; attention?: boolean; open: boolean;
  onToggle: (id: string, open: boolean) => void; onRemove?: () => void; removeLabel?: string;
  /** Shows a ↻ that asks the producer for a fresh view. */
  onRefresh?: () => void; variant: Variant; children: React.ReactNode;
}) {
  return (
    <section
      className={`${styles.card} ${attention ? styles.attention : ''} ${variant === 'mobile' ? styles.mobile : ''}`}
      data-view-card={id}
      data-open={open}
    >
      <div className={styles.head}>
        <button type="button" className={styles.toggle} onClick={() => onToggle(id, open)} aria-expanded={open}>
          <span className={styles.chevron} aria-hidden="true">{open ? '▾' : '▸'}</span>
          <span className={styles.title}>{attention && <span className={styles.dot} aria-label="waits on you" />}{title}</span>
          <span className={styles.summary}>{summary}</span>
        </button>
        {onRefresh && <button type="button" className={styles.remove} onClick={onRefresh} title="Ask the agent to refresh this view (sends a prompt)" aria-label={`Refresh view: ${title}`} data-refresh>↻</button>}
        {onRemove && <button type="button" className={styles.remove} onClick={onRemove} title={removeLabel} aria-label={`${removeLabel}: ${title}`}>×</button>}
      </div>
      {open && <div className={styles.body}>{children}</div>}
    </section>
  );
}

const ViewCard = React.memo(function ViewCard({ view, overlordId, open, onToggle, onSend, variant, now }: {
  view: SessionView; overlordId: string; open: boolean; onToggle: (id: string, open: boolean) => void; onSend?: Send; variant: Variant; now: number;
}) {
  const summary = useMemo(() => viewSummary(view), [view]);
  const remove = useCallback(() => removeView(overlordId, view.surfaceId), [overlordId, view.surfaceId]);
  const refresh = useCallback(async () => {
    const result = await requestViewAction(overlordId, view.surfaceId, 'refresh', {});
    if (result) onSend?.(result.userMessage);
  }, [overlordId, view.surfaceId, onSend]);
  return (
    <CardShell id={view.surfaceId} title={view.title} summary={summary} attention={view.attention} open={open} onToggle={onToggle}
      onRemove={remove} removeLabel="Remove this view" onRefresh={view.refreshPrompt && onSend ? refresh : undefined} variant={variant}>
      {view.component === 'Decisions' && <DecisionsView view={view} overlordId={overlordId} onSend={onSend} />}
      {view.component === 'Stages' && <StagesView view={view} />}
      {view.component === 'Markdown' && <MarkdownView view={view} onSend={onSend} />}
      {view.component === 'Diff' && <DiffView diff={view.data.diff ?? ''} title={view.title} variant={variant} />}
      <div className={styles.age} title={new Date(view.updatedAt).toLocaleString()}>updated {fetchedAgo(view.updatedAt, now)}</div>
    </CardShell>
  );
});

/** Background commands of the session: the list the dock used to hold. */
function BackgroundBody({ lists, sessionId }: { lists: DockLists; sessionId: string }) {
  // Finished lines fold while something still runs; alone they are the content.
  const [chosen, setChosen] = useState<boolean | undefined>(undefined);
  const finishedOpen = chosen ?? lists.allRunning.length === 0;
  return (
    <div className={styles.background}>
      <ProgressList lists={lists} sessionId={sessionId} finishedOpen={finishedOpen} onToggleFinished={() => setChosen(!finishedOpen)} standalone />
    </div>
  );
}

/** The session's right-column cards, each one line when folded: the agent's
 *  and scripts' views (the ones that wait on the user first), then the built-in
 *  ones — a card per step group and one for background commands. Renders
 *  nothing when there is none of them. */
export const ViewStack = React.memo(function ViewStack({ views, overlordId, onSend, variant = 'desktop', headClassName, pins, progress, sessionId }: {
  views: readonly SessionView[] | undefined;
  overlordId: string | undefined;
  onSend?: Send;
  variant?: Variant;
  headClassName?: string;
  /** The session's pins: its step groups become cards. */
  pins?: readonly (StepPin & { kind?: string })[];
  /** The session's background commands, with the id their history is read by. */
  progress?: readonly BackgroundProgress[];
  sessionId?: string;
}) {
  const [openMap, setOpenMap] = useState<Record<string, boolean>>(readOpen);
  const [now, setNow] = useState(() => Date.now());
  const ordered = useMemo(() => orderViews(views ?? []), [views]);
  const stepGroups = useMemo(() => groupSteps((pins ?? []).filter(p => p.kind === 'todo')), [pins]);
  const lists = useDockLists(progress, sessionId);
  const hasBackground = !!sessionId && lists.allRunning.length + lists.finished.length > 0;
  const key = useCallback((id: string) => `${overlordId}:${id}`, [overlordId]);
  const setOpen = useCallback((id: string, value: boolean) => {
    setOpenMap(m => {
      const next = { ...m, [key(id)]: value };
      try { localStorage.setItem(OPEN_KEY, JSON.stringify(next)); } catch { /* private mode */ }
      return next;
    });
  }, [key]);
  const toggle = useCallback((id: string, open: boolean) => setOpen(id, !open), [setOpen]);

  useEffect(() => {
    if (!ordered.length) return; // only view cards show an age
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
      requestAnimationFrame(() => {
        const card = document.querySelector(`[data-view-card="${CSS.escape(id)}"]`);
        card?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        // An open card already in sight would not change at all: the click would look dead.
        card?.animate?.([
          { boxShadow: '0 0 0 2px #d4af37, 0 0 18px rgba(212, 175, 55, 0.45)' },
          { boxShadow: '0 0 0 2px #d4af37, 0 0 18px rgba(212, 175, 55, 0.45)', offset: 0.4 },
          { boxShadow: '0 0 0 2px transparent, 0 0 18px transparent' },
        ], { duration: 1400, easing: 'ease-out' });
      });
    };
    window.addEventListener(VIEW_FOCUS_EVENT, onFocus);
    return () => window.removeEventListener(VIEW_FOCUS_EVENT, onFocus);
  }, [setOpen]);

  if (!overlordId || (ordered.length === 0 && stepGroups.length === 0 && !hasBackground)) return null;
  // Running work shows unfolded until the user folds it; their choice then stays.
  const backgroundOpen = openMap[key(BACKGROUND_VIEW_ID)] ?? lists.allRunning.length > 0;
  return (
    <div className={styles.stack} data-view-stack>
      <h3 className={headClassName ?? styles.heading}>Views</h3>
      {ordered.map(v => (
        <ViewCard key={v.surfaceId} view={v} overlordId={overlordId} open={!!openMap[key(v.surfaceId)]} onToggle={toggle} onSend={onSend} variant={variant} now={now} />
      ))}
      {stepGroups.map(g => {
        const id = stepsViewId(g.key);
        return (
          <CardShell key={id} id={id} title={g.title} summary={stepsSummary(g.steps)} open={!!openMap[key(id)]} onToggle={toggle}
            onRemove={() => void removeStepGroup(g.key, overlordId).catch(() => { /* next snapshot shows the truth */ })} removeLabel="Remove these steps" variant={variant}>
            <div className={styles.steps} data-step-group={g.title}><StepList steps={g.steps} variant={variant} /></div>
          </CardShell>
        );
      })}
      {hasBackground && (
        <CardShell id={BACKGROUND_VIEW_ID} title="Background" summary={dockSummary(lists)} open={backgroundOpen} onToggle={toggle} variant={variant}>
          <BackgroundBody lists={lists} sessionId={sessionId} />
        </CardShell>
      )}
    </div>
  );
});
