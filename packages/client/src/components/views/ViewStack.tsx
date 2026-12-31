import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { BackgroundProgress, RoomAnswerHead, Session, SessionView } from '../../types';
import { fetchedAgo } from '../GitSyncStatus';
import { renderMarkdown } from '../../lib/renderMarkdown';
import { clickedAskPrompt } from '../../lib/askLink';
import { VIEW_FOCUS_EVENT } from '../../lib/viewMarker';
import { ProgressList, dockSummary, useDockLists, type DockLists } from '../ProgressCard';
import { StepList, groupSteps, stepsSummary, type StepPin } from '../TodoGroup';
import { removeStepGroup } from '../TodoList';
import { BACKGROUND_VIEW_ID, STAGE_ICON, decisionsOf, optionLayout, orderViews, removeView, requestViewAction, answerWritten, stagesOf, stepsViewId, viewSummary } from './viewModel';
import { DiffView } from './DiffView';
import { isAnswerPin, moveAnswer, removeRoomAnswer } from '../../lib/answerPin';
import { sessionDisplayName } from '../../lib/sessionRef';
import { PinLevel, type Level } from '../PinLevel';
import { ReadingDialog } from '../ReadingDialog';
import { useAnswerText } from './answerText';
import { renderMarkdown as renderFeedMarkdown } from '../detail/markdown';
import panelStyles from '../DetailPanel.module.css';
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

/** Copies a code block; true when the click was on its copy button. Here and not
 *  only in the session panel's page-wide handler: the room view and the phone have none. */
function copiedCode(target: EventTarget): boolean {
  const btn = (target as HTMLElement).closest<HTMLElement>('.codeCopyBtn');
  if (!btn) return false;
  const pre = btn.closest('.codeBlock')?.querySelector('pre');
  const flash = (label: string) => {
    btn.textContent = label;
    btn.classList.add('codeCopyBtnDone');
    setTimeout(() => { btn.textContent = 'copy'; btn.classList.remove('codeCopyBtnDone'); }, 1200);
  };
  const text = (pre?.querySelector('code') ?? pre)?.textContent ?? '';
  if (!navigator.clipboard) flash('failed');
  else navigator.clipboard.writeText(text).then(() => flash('copied'), () => flash('failed'));
  return true;
}

/** `feed` = as in the conversation (path, ticket and PR links, code copy). */
const MarkdownView = React.memo(function MarkdownView({ markdown, feed, onSend }: { markdown: string; feed: boolean; onSend?: Send }) {
  const html = useMemo(() => (feed ? renderFeedMarkdown : renderMarkdown)(markdown.trimEnd()), [feed, markdown]);
  const onClick = useCallback((e: React.MouseEvent) => {
    // Handled here: the session panel's page-wide handler must not act on it again.
    if (copiedCode(e.target)) { e.preventDefault(); e.stopPropagation(); return; }
    const prompt = clickedAskPrompt(e.target);
    if (!prompt || !onSend) return;
    e.preventDefault();
    e.stopPropagation();
    if (onSend(prompt) !== false) (e.target as HTMLElement).closest('.askLink')?.classList.add('askLinkUsed');
  }, [onSend]);
  return <div className={feed ? `${panelStyles.markdownContent} ${styles.answer}` : styles.markdown} data-ask-scope={onSend ? '' : undefined} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
});

/** The frame every card shares: a one-line head that folds the body. */
function CardShell({ id, title, summary, attention, open, onToggle, onRemove, removeLabel, onRefresh, onExpand, level, variant, children }: {
  id: string; title: string; summary: string; attention?: boolean; open: boolean;
  onToggle: (id: string, open: boolean) => void; onRemove?: () => void; removeLabel?: string;
  /** Shows a ↻ that asks the producer for a fresh view. */
  onRefresh?: () => void;
  /** Shows a ⤢ that opens the text in a dialog. */
  onExpand?: () => void;
  /** The Room / Session tag. */
  level?: React.ReactNode; variant: Variant; children: React.ReactNode;
}) {
  return (
    <section
      className={`${styles.card} ${attention ? styles.attention : ''} ${variant === 'mobile' ? styles.mobile : ''}`}
      data-view-card={id}
      data-open={open}
      data-answer={isAnswerPin(id) || undefined}
    >
      <div className={styles.head}>
        <button type="button" className={styles.toggle} onClick={() => onToggle(id, open)} aria-expanded={open}>
          <span className={styles.chevron} aria-hidden="true">{open ? '▾' : '▸'}</span>
          <span className={styles.title}>{attention && <span className={styles.dot} aria-label="waits on you" />}{title}</span>
          <span className={styles.summary}>{summary}</span>
        </button>
        {level && <span className={styles.level}>{level}</span>}
        {onExpand && (
          <button type="button" className={styles.remove} onClick={onExpand} title="Open in a window" aria-label={`Open in a window: ${title}`} data-expand>
            <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" /></svg>
          </button>
        )}
        {onRefresh && <button type="button" className={styles.remove} onClick={onRefresh} title="Ask the agent to refresh this view (sends a prompt)" aria-label={`Refresh view: ${title}`} data-refresh>↻</button>}
        {onRemove && <button type="button" className={styles.remove} onClick={onRemove} title={removeLabel} aria-label={`${removeLabel}: ${title}`}>×</button>}
      </div>
      {open && <div className={styles.body}>{children}</div>}
    </section>
  );
}

const ViewCard = React.memo(function ViewCard({ view, overlordId, open, onToggle, onSend, onExpand, level, variant, now }: {
  view: SessionView; overlordId: string; open: boolean; onToggle: (id: string, open: boolean) => void; onSend?: Send;
  onExpand: (id: string) => void; level?: LevelOf; variant: Variant; now: number;
}) {
  const summary = useMemo(() => viewSummary(view), [view]);
  const remove = useCallback(() => removeView(overlordId, view.surfaceId), [overlordId, view.surfaceId]);
  const refresh = useCallback(async () => {
    const result = await requestViewAction(overlordId, view.surfaceId, 'refresh', {});
    if (result) onSend?.(result.userMessage);
  }, [overlordId, view.surfaceId, onSend]);
  return (
    <CardShell id={view.surfaceId} title={view.title} summary={summary} attention={view.attention} open={open} onToggle={onToggle}
      onRemove={remove} removeLabel={isAnswerPin(view.surfaceId) ? 'Unpin this answer' : 'Remove this view'} onRefresh={view.refreshPrompt && onSend ? refresh : undefined}
      onExpand={view.component === 'Markdown' ? () => onExpand(view.surfaceId) : undefined} level={isAnswerPin(view.surfaceId) ? level?.(view.surfaceId, 'session') : undefined} variant={variant}>
      {view.component === 'Decisions' && <DecisionsView view={view} overlordId={overlordId} onSend={onSend} />}
      {view.component === 'Stages' && <StagesView view={view} />}
      {view.component === 'Markdown' && <MarkdownView markdown={view.data.markdown ?? ''} feed={isAnswerPin(view.surfaceId)} onSend={onSend} />}
      {view.component === 'Diff' && <DiffView diff={view.data.diff ?? ''} title={view.title} variant={variant} />}
      <div className={styles.age} title={new Date(view.updatedAt).toLocaleString()}>{isAnswerPin(view.surfaceId) ? `${answerWritten(view.surfaceId)} · pinned` : 'updated'} {fetchedAgo(view.updatedAt, now)}</div>
    </CardShell>
  );
});

/** Draws the Room / Session tag of an answer. */
type LevelOf = (id: string, level: Level, from?: string) => React.ReactNode;

/** A room answer's text, read when shown. */
function AnswerBody({ head, cwd, onSend }: { head: RoomAnswerHead; cwd: string; onSend?: Send }) {
  const { text, failed, retry } = useAnswerText(cwd, head, true);
  if (text !== undefined) return <MarkdownView markdown={text} feed onSend={onSend} />;
  return (
    <div className={styles.loading}>
      {failed ? <>Could not load the text. <button type="button" className={styles.retry} onClick={retry}>Try again</button></> : 'Loading…'}
    </div>
  );
}

const RoomAnswerCard = React.memo(function RoomAnswerCard({ head, cwd, from, open, onToggle, onSend, onExpand, onChanged, level, variant, now }: {
  head: RoomAnswerHead; cwd: string; from?: string; open: boolean; onToggle: (id: string, open: boolean) => void; onSend?: Send;
  onExpand: (id: string) => void; onChanged?: () => void; level: LevelOf; variant: Variant; now: number;
}) {
  const id = head.surfaceId;
  return (
    <CardShell id={id} title={head.title} summary="" open={open} onToggle={onToggle} onExpand={() => onExpand(id)} level={level(id, 'room', head.fromOverlordId)}
      onRemove={() => void removeRoomAnswer(id, cwd).then(ok => { if (ok) onChanged?.(); })} removeLabel="Unpin this answer" variant={variant}>
      <AnswerBody head={head} cwd={cwd} onSend={onSend} />
      <div className={styles.age} title={new Date(head.updatedAt).toLocaleString()}>{from && <>from {from} · </>}{answerWritten(id)} · pinned {fetchedAgo(head.updatedAt, now)}</div>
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
export const ViewStack = React.memo(function ViewStack({ views, overlordId, onSend, variant = 'desktop', headClassName, pins, progress, sessionId, roomAnswers, roomCwd, roomSessions, onChanged }: {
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
  /** Answers pinned to the room; they show in every session of it, and in the room view (no `overlordId`). */
  roomAnswers?: readonly RoomAnswerHead[];
  roomCwd?: string;
  roomSessions?: Session[];
  /** After a move or an unpin, for views no snapshot refreshes. */
  onChanged?: () => void;
}) {
  const [openMap, setOpenMap] = useState<Record<string, boolean>>(readOpen);
  const [now, setNow] = useState(() => Date.now());
  const ordered = useMemo(() => orderViews(views ?? []), [views]);
  const stepGroups = useMemo(() => groupSteps((pins ?? []).filter(p => p.kind === 'todo')), [pins]);
  const lists = useDockLists(progress, sessionId);
  const hasBackground = !!sessionId && lists.allRunning.length + lists.finished.length > 0;
  const answers = useMemo(() => (roomCwd ? roomAnswers ?? [] : []), [roomAnswers, roomCwd]);
  // Folding a room answer holds for every session of the room.
  const inRoom = useMemo(() => new Set(answers.map(a => a.surfaceId)), [answers]);
  const key = useCallback((id: string) => (inRoom.has(id) ? `room:${roomCwd}:${id}` : `${overlordId}:${id}`), [inRoom, roomCwd, overlordId]);
  const setOpen = useCallback((id: string, value: boolean) => {
    setOpenMap(m => {
      const next = { ...m, [key(id)]: value };
      try { localStorage.setItem(OPEN_KEY, JSON.stringify(next)); } catch { /* private mode */ }
      return next;
    });
  }, [key]);
  const toggle = useCallback((id: string, open: boolean) => setOpen(id, !open), [setOpen]);

  useEffect(() => {
    if (!ordered.length && !answers.length) return; // only view cards show an age
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, [ordered, answers]);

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

  const [dialogId, setDialogId] = useState<string | null>(null);
  const closeDialog = useCallback(() => setDialogId(null), []);
  const dialogView = dialogId ? ordered.find(v => v.surfaceId === dialogId) : undefined;
  const dialogHead = dialogId && !dialogView ? answers.find(a => a.surfaceId === dialogId) : undefined;

  const level = useCallback<LevelOf>((id, at, from) => {
    // Room view: back to the session it came from, or a choice when that one is gone.
    const session = overlordId ?? (roomSessions?.some(s => s.overlordId === from) ? from : undefined);
    return (
      <PinLevel pinId={id} level={at} overlordId={session} sessions={roomSessions} onMoved={onChanged}
        move={async (to, target) => {
          const failed = await moveAnswer(id, to, target.overlordId, roomCwd);
          // An unfolded card stays unfolded on its new level.
          if (!failed) setOpenMap(m => {
            const [a, b] = [`room:${roomCwd}:${id}`, `${target.overlordId}:${id}`];
            const next = { ...m, [to === 'room' ? a : b]: !!m[to === 'room' ? b : a] };
            try { localStorage.setItem(OPEN_KEY, JSON.stringify(next)); } catch { /* private mode */ }
            return next;
          });
          return failed;
        }} />
    );
  }, [overlordId, roomSessions, roomCwd, onChanged]);
  const fromName = (a: RoomAnswerHead) => {
    const s = a.fromOverlordId ? roomSessions?.find(x => x.overlordId === a.fromOverlordId) : undefined;
    return s ? sessionDisplayName(s) : a.fromName;
  };

  if (answers.length === 0 && (!overlordId || ordered.length === 0 && stepGroups.length === 0 && !hasBackground)) return null;
  // Running work shows unfolded until the user folds it; their choice then stays.
  const backgroundOpen = openMap[key(BACKGROUND_VIEW_ID)] ?? lists.allRunning.length > 0;
  return (
    <div className={styles.stack} data-view-stack>
      <h3 className={headClassName ?? styles.heading}>Views</h3>
      {overlordId && ordered.map(v => (
        <ViewCard key={v.surfaceId} view={v} overlordId={overlordId} open={!!openMap[key(v.surfaceId)]} onToggle={toggle} onSend={onSend} onExpand={setDialogId} level={level} variant={variant} now={now} />
      ))}
      {roomCwd && answers.map(a => (
        <RoomAnswerCard key={a.surfaceId} head={a} cwd={roomCwd} from={fromName(a)} open={!!openMap[key(a.surfaceId)]} onToggle={toggle} onSend={onSend}
          onExpand={setDialogId} onChanged={onChanged} level={level} variant={variant} now={now} />
      ))}
      {(dialogView || dialogHead) && (
        <ReadingDialog title={(dialogView ?? dialogHead)!.title} onClose={closeDialog}
          badge={isAnswerPin(dialogId!) ? level(dialogId!, dialogView ? 'session' : 'room', dialogHead?.fromOverlordId) : undefined}>
          {dialogView
            ? <MarkdownView markdown={dialogView.data.markdown ?? ''} feed onSend={onSend} />
            : <AnswerBody head={dialogHead!} cwd={roomCwd!} onSend={onSend} />}
        </ReadingDialog>
      )}
      {stepGroups.map(g => {
        const id = stepsViewId(g.key);
        return (
          <CardShell key={id} id={id} title={g.title} summary={stepsSummary(g.steps)} open={!!openMap[key(id)]} onToggle={toggle}
            onRemove={() => void removeStepGroup(g.key, overlordId!).catch(() => { /* next snapshot shows the truth */ })} removeLabel="Remove these steps" variant={variant}>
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
