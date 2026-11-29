import React, { useEffect, useState } from 'react';
import type { Room, Session } from '../types';
import { JiraChips } from './JiraChips';
import { PrChips, RoomPrCard, prRefFromUrl } from './PrChips';
import { PrHoverCard } from './PrHoverCard';
import { usePrMeta } from '../hooks/usePrMeta';
import { PinBar, PinAdder, deletePin, jiraKeyOf } from './PinBar';
import { TodoList } from './TodoList';
import { renderMarkdown } from '../lib/renderMarkdown';
import styles from './SessionContextPanel.module.css';
import { ReadingDialog } from './ReadingDialog';
import { JiraHoverCard } from './JiraHoverCard';
import { QuestionList } from './QuestionList';
import { useSessionQuestions } from '../lib/questions';
import { ContextViewSwitch, GlobalContextNotes, RoomContextNotes, SessionContextNotes, useContextView, useNotesFilled, type ContextTab } from './ContextView';

const SESSION_TABS: readonly ContextTab[] = [
  { view: 'context', label: 'Tickets & PRs' },
  { view: 'questions', label: 'Q&A', title: 'Your questions in this session, with the answers' },
  { view: 'notes', label: 'Notes', title: "This session's notes" },
  { view: 'room', label: 'Room', title: "This room's notes" },
  { view: 'global', label: 'Global', title: 'Global notes — shared by every room and session' },
];
const SESSION_VIEWS = SESSION_TABS.map(t => t.view);

interface Props {
  session: Session | null;
  room: Room | null;
  name?: string;
  jiraBaseUrl?: string;
}

/** The full plan in the shared reading dialog. */
function PlanDialog({ title, status, body, onClose }: { title: string; status: string; body: string | null; onClose: () => void }) {
  return (
    <ReadingDialog title={title} onClose={onClose} badge={<span className={styles.planStatus} data-status={status}>{status}</span>}>
      <div className={styles.markdown} dangerouslySetInnerHTML={{ __html: body === null ? 'Loading…' : renderMarkdown(body) }} />
    </ReadingDialog>
  );
}

/** "Make own" under a mentioned PR: pins it to the session, which lists it as own. */
function PromotePr({ url, overlordId, label }: { url: string; overlordId: string; label: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <button
      type="button"
      className={styles.promote}
      aria-label={`Make ${label} this session's PR`}
      onClick={() => {
        setFailed(false);
        fetch('/api/pins', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ overlordId, url, kind: 'pr' }),
        }).then(r => { if (!r.ok) setFailed(true); }).catch(() => setFailed(true));
      }}
    >
      {failed ? 'Failed — retry' : '↑ Make own'}
    </button>
  );
}

export function SessionContextPanel({ session, room, name, jiraBaseUrl }: Props) {
  const plan = session?.latestPlan;
  const [body, setBody] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [planOpen, setPlanOpen] = useState(false);
  // overlordId is stable across /clear and resume; sessionId is the fallback.
  const [view, switchView] = useContextView('overlord.sessionContextViews', session ? session.overlordId ?? session.sessionId : undefined, SESSION_VIEWS);
  const notesFilled = useNotesFilled({ sessionId: session?.sessionId, cwd: room?.cwd });
  // Refetch when the last assistant message or the state moves (a turn ended).
  const questions = useSessionQuestions(session?.sessionId, `${session?.state}|${session?.lastMessage ?? ''}`);
  // State, not a ref: the hover card attaches listeners once the section mounts.
  const [ticketSection, setTicketSection] = useState<HTMLElement | null>(null);
  const [prSection, setPrSection] = useState<HTMLElement | null>(null);
  // Optimistic ticket order until the snapshot catches up; dropped once it does.
  const [localOrder, setLocalOrder] = useState<string[] | null>(null);
  const prMeta = usePrMeta();
  const [mentionedOpen, setMentionedOpen] = useState(false);
  const serverOrder = session?.jiraKeys?.join('|');
  useEffect(() => { setLocalOrder(null); }, [serverOrder]);
  useEffect(() => {
    setBody(null);
    setError(false);
    if (!plan) return;
    let cancelled = false;
    void fetch(`/api/artifacts/${encodeURIComponent(plan.artifactId)}`)
      .then(async r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<{ artifact?: { body?: string } }>;
      })
      .then(data => { if (!cancelled) setBody(data.artifact?.body ?? ''); })
      .catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [plan?.artifactId, plan?.updatedAt, retry]);

  if (!session) {
    return room
      ? <aside className={styles.reserved} aria-label={`Reserved context for room ${room.name}`} />
      : <div className={styles.empty}>Select a room or session</div>;
  }

  const sessionPins = session.pins ?? [];
  const roomPins = room?.pins ?? [];
  const roomTicketKeys = new Set(roomPins.map(jiraKeyOf).filter((k): k is string => !!k));
  const allPins = [...sessionPins, ...roomPins];
  // One ordered ticket list (the server applies the user's ↑/↓ order to
  // jiraKeys): session ticket pins and mentioned tickets mixed, in that order.
  const orderedKeys = localOrder ?? session.jiraKeys ?? [];
  const sessionTicketPin = (k: string) => sessionPins.find(p => jiraKeyOf(p) === k);
  const listedKeys = new Set(orderedKeys);
  const loneSessionTicketPins = sessionPins.filter(p => p.kind === 'ticket' && !listedKeys.has(jiraKeyOf(p) ?? ''));
  const moveTicket = (from: number, to: number) => {
    if (to < 0 || to >= orderedKeys.length) return;
    const next = [...orderedKeys];
    const [k] = next.splice(from, 1);
    next.splice(to, 0, k);
    setLocalOrder(next);
    void fetch(`/api/sessions/${encodeURIComponent(session.sessionId)}/ticket-order`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: next }),
    }).catch(() => setLocalOrder(null));
  };
  const id = session.overlordId ?? session.sessionId;
  // Every PR — pinned (session, then room) and detected — is one card list;
  // a pinned card's × unpins. A PR pin whose URL is not a GitHub PR stays a chip.
  const prPinned = new Map<string, () => void>();
  const prs: string[] = [];
  const addPr = (ref: string) => { if (!prs.some(r => r.toLowerCase() === ref.toLowerCase())) prs.push(ref); };
  for (const [pins, target] of [[sessionPins, { overlordId: id }], [roomPins, { cwd: room?.cwd }]] as const) {
    for (const p of pins) {
      const ref = p.kind === 'pr' ? prRefFromUrl(p.url) : undefined;
      if (!ref || prPinned.has(ref.toLowerCase())) continue;
      prPinned.set(ref.toLowerCase(), () => deletePin(p.id, target));
      addPr(ref);
    }
  }
  // A detected PR is the session's own when it opened it, pushed its head
  // branch, or the PR names one of the session's tickets. Everything else was
  // only mentioned (e.g. a `gh pr list` lookup) and folds into a collapsed
  // "Mentioned" group; "Make own" pins it.
  const ticketKeys = (session.jiraKeys ?? []).map(k => k.toUpperCase());
  const namesTicket = (text: string | undefined) => !!text && ticketKeys.some(k => text.toUpperCase().includes(k));
  const authored = new Set((session.prRefsAuthored ?? []).map(r => r.toLowerCase()));
  const pushed = new Set((session.branches ?? []).map(b => b.toLowerCase()));
  const isOwnPr = (ref: string) => {
    if (authored.has(ref.toLowerCase())) return true;
    const m = prMeta[ref];
    const repo = ref.slice(0, ref.lastIndexOf('#'));
    return (!!m?.headRef && pushed.has(`${repo}:${m.headRef}`.toLowerCase())) || namesTicket(m?.headRef) || namesTicket(m?.title);
  };
  const mentionedPrs: string[] = [];
  for (const r of session.prRefs ?? []) {
    if (prs.some(p => p.toLowerCase() === r.toLowerCase())) continue;
    if (isOwnPr(r)) addPr(r); else mentionedPrs.push(r);
  }
  const isCardPin = (p: typeof sessionPins[number]) => p.kind === 'pr' && !!prRefFromUrl(p.url);
  const pinsOfKind = (kind: 'ticket' | 'pr' | 'other') => {
    const matches = (p: typeof sessionPins[number]) => kind === 'other'
      ? p.kind !== 'ticket' && p.kind !== 'pr' : p.kind === kind && !isCardPin(p);
    return <>
      <PinBar pins={sessionPins.filter(matches)} overlordId={id} multiline adoptSessionId={session.sessionId} hideAdder hoverCard={kind === 'pr'} roomCwd={room?.cwd} roomPins={roomPins} />
      {room && <PinBar pins={roomPins.filter(matches)} cwd={room.cwd} multiline adoptSessionId={session.sessionId} hideAdder hoverCard={kind === 'pr'} />}
    </>;
  };
  const roomPr = room?.pullRequest;
  const showRoomPr = roomPr && !allPins.some(p => p.url === roomPr.url)
    && !(session.prRefs ?? []).some(ref => {
      const m = roomPr.url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i);
      return m && ref.toLowerCase() === `${m[1]}#${m[2]}`.toLowerCase();
    });
  // The room PR belongs to whatever branch the folder has checked out — often
  // left over from another ticket. Own only when the branch names one of the
  // session's tickets or the session pushed it; otherwise it is a mention.
  const roomBranch = room?.gitBranch;
  const roomPrOwn = !!roomBranch && (namesTicket(roomBranch)
    || [...pushed].some(b => b.endsWith(`:${roomBranch.toLowerCase()}`)));
  const mentionedCount = mentionedPrs.length + (showRoomPr && !roomPrOwn ? 1 : 0);

  return (
    <aside className={styles.panel} aria-label="Session context">
      <ContextViewSwitch tabs={SESSION_TABS} view={view} onChange={switchView} filled={notesFilled} />
      {view === 'questions' && <QuestionList sessionId={session.sessionId} {...questions} />}
      {view === 'notes' && <SessionContextNotes sessionId={session.sessionId} />}
      {view === 'room' && (room ? <RoomContextNotes cwd={room.cwd} /> : <p className={styles.muted}>No room</p>)}
      {view === 'global' && <GlobalContextNotes />}
      {view === 'context' && <>
      <section ref={setTicketSection} className={styles.card} aria-label="Ticket">
        <JiraHoverCard container={ticketSection} baseUrl={jiraBaseUrl} />
        <h3 className={styles.sectionHead}>Ticket<span className={styles.headAdder}><PinAdder overlordId={id} kind="ticket" jiraBaseUrl={jiraBaseUrl} /></span></h3>
        {orderedKeys.map((k, i) => {
          const pin = sessionTicketPin(k);
          return (
            <div key={k} className={styles.ticketRow}>
              {pin
                ? <PinBar pins={[pin]} overlordId={id} multiline adoptSessionId={session.sessionId} hideAdder hoverCard roomCwd={room?.cwd} roomPins={roomPins} />
                : <JiraChips keys={[k]} baseUrl={jiraBaseUrl} sessionId={session.sessionId} card hoverCard pinTo={id} pinRoom={room?.cwd} roomKeys={roomTicketKeys} />}
              {orderedKeys.length > 1 && (
                <span className={styles.ticketMove}>
                  <button type="button" aria-label={`Move ${k} up`} title="Move up" disabled={i === 0} onClick={() => moveTicket(i, i - 1)}>↑</button>
                  <button type="button" aria-label={`Move ${k} down`} title="Move down" disabled={i === orderedKeys.length - 1} onClick={() => moveTicket(i, i + 1)}>↓</button>
                </span>
              )}
            </div>
          );
        })}
        {loneSessionTicketPins.length > 0 && <PinBar pins={loneSessionTicketPins} overlordId={id} multiline adoptSessionId={session.sessionId} hideAdder hoverCard roomCwd={room?.cwd} roomPins={roomPins} />}
        {room && <PinBar pins={roomPins.filter(p => p.kind === 'ticket' && !listedKeys.has(jiraKeyOf(p) ?? ''))} cwd={room.cwd} multiline adoptSessionId={session.sessionId} hideAdder hoverCard />}
        {!orderedKeys.length && !allPins.some(p => p.kind === 'ticket') && <p className={styles.muted}>No ticket attached</p>}
      </section>
      <section ref={setPrSection} className={styles.card} aria-label="Pull requests">
        <PrHoverCard container={prSection} />
        <h3 className={styles.sectionHead}>PR<span className={styles.headAdder}><PinAdder overlordId={id} kind="pr" /></span></h3>
        <PrChips refs={prs} card sessionId={session.sessionId} hoverCard pinned={prPinned} pinTo={id} />
        {pinsOfKind('pr')}
        {/* The room's branch PR, drawn as the same card as PrChips. */}
        {showRoomPr && roomPrOwn && <RoomPrCard pr={roomPr} hoverCard pinTo={id} />}
        {mentionedCount > 0 && <>
          <button
            type="button"
            className={styles.mentionedToggle}
            aria-expanded={mentionedOpen}
            onClick={() => setMentionedOpen(o => !o)}
            title="PRs this session only mentioned — pin one to make it this session's PR"
          >
            {mentionedOpen ? '▾' : '▸'} Mentioned · {mentionedCount}
          </button>
          {mentionedOpen && <>
            {mentionedPrs.map(r => (
              <div key={r} className={styles.mentionedItem}>
                <PrChips refs={[r]} card sessionId={session.sessionId} hoverCard pinTo={id} />
                <PromotePr url={prMeta[r]?.url || `https://github.com/${r.replace('#', '/pull/')}`} overlordId={id} label={r} />
              </div>
            ))}
            {showRoomPr && !roomPrOwn && (
              <div className={styles.mentionedItem}>
                <RoomPrCard pr={roomPr} hoverCard pinTo={id} />
                <PromotePr url={roomPr.url} overlordId={id} label={`#${roomPr.number}`} />
              </div>
            )}
          </>}
        </>}
        {!prs.length && !showRoomPr && !allPins.some(p => p.kind === 'pr' && !isCardPin(p)) && <p className={styles.muted}>No PR attached</p>}
      </section>
      <section className={styles.card} aria-label="Plan">
        <h3>Plan</h3>
        {plan ? <>
          {/* A small card like the ticket ones; the full plan opens in a dialog. */}
          <div className={styles.planWrap}>
          <button type="button" className={styles.planCard} onClick={() => setPlanOpen(true)} title="Open plan">
            <span className={styles.planCardTop}>
              <svg className={styles.planIcon} width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="3" y="1.75" width="10" height="12.5" rx="1.5" />
                <line x1="5.75" y1="5.5" x2="10.25" y2="5.5" />
                <line x1="5.75" y1="8" x2="10.25" y2="8" />
                <line x1="5.75" y1="10.5" x2="8.5" y2="10.5" />
              </svg>
              <span className={styles.planTitle}>{plan.title}</span>
              <span className={styles.planStatus} data-status={plan.status}>{plan.status}</span>
            </span>
          </button>
          {/* × archives the plan (status 'archived'): it leaves the column but
              stays in the room's Plans tab, so nothing is lost. */}
          <button
            type="button"
            className={styles.planRemove}
            aria-label={`Archive plan ${plan.title}`}
            title="Archive plan — hides it here; still in the room's Plans tab"
            onClick={() => {
              void fetch(`/api/artifacts/${encodeURIComponent(plan.artifactId)}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ status: 'archived' }),
              });
            }}
          >×</button>
          </div>
          {error && <button className={styles.retry} onClick={() => setRetry(n => n + 1)}>Retry</button>}
          {planOpen && <PlanDialog title={plan.title} status={plan.status} body={body} onClose={() => setPlanOpen(false)} />}
        </> : <p className={styles.muted}>No plan attached</p>}
      </section>
      <section className={styles.card} aria-label="Pins">
        <h3 className={styles.sectionHead}>Pins<span className={styles.headAdder}><PinAdder overlordId={id} /></span></h3>
        {pinsOfKind('other')}
      </section>
      <section className={styles.card} aria-label="TODO">
        <TodoList pins={sessionPins} overlordId={id} headClassName={styles.sectionHead} roomCwd={room?.cwd} roomPins={roomPins} />
      </section>
      </>}
    </aside>
  );
}
