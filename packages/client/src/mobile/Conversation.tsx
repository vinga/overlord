import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { renderMarkdown } from '../lib/renderMarkdown';
import { withViewStubs, clickedViewGo } from '../lib/viewMarker';
import { showOrRestoreView } from '../lib/viewChips';
import { requestStop } from '../lib/stopRequest';
import { PendingStopPill } from '../components/PendingStopPill';
import { clickedAskPrompt, markUsedAskLinks } from '../lib/askLink';
import { QuestionPrompt } from '../components/QuestionPrompt';
import { isBusy } from '../lib/sessionAttention';
import { harnessLabel } from '../lib/harnessText';
import { isLongText, longTextLabel, longTextSize } from '../lib/longText';
import { assistantDisplayName } from '../components/detail/markdown';
import { useRetainedFeed } from '../hooks/useRetainedFeed';
import type { ActivityItem } from '../types';
import type { MobileSessionRow } from './groupSessions';
import { buildFeed, stepsLabel, type FeedBlock } from './feedModel';
import { Composer } from './Composer';
import { AppMenuButton } from './AppMenu';
import { SessionStarButton } from './SessionStarButton';
import { SessionNavigation } from './SessionNavigation';
import { revealExpanded } from './revealExpanded';
import { StatusBadge } from './StatusBadge';
import { NotesSheet, useNotesFilled } from './NotesSheet';
import { DetailsSheet } from './DetailsSheet';
import styles from './mobile.module.css';
import questionStyles from './question.module.css';

/** Distance from the bottom, in px, that still counts as "reading the end". */
const NO_STARRED: readonly MobileSessionRow[] = [];
const STICK_THRESHOLD = 120;
/** Upper bound for reading a whole closed transcript from its end. */
const FAR_FUTURE = '9999-12-31T00:00:00.000Z';
/** Feed items rendered at once; a phone pays for every DOM node. */
const RENDER_WINDOW = 80;
/** Items fetched per "Show earlier" once the local ones run out. */
const OLDER_PAGE = 20;
/** How long the jump-to-latest button stays after scrolling stops. */
const JUMP_VISIBLE_MS = 2500;
/** A sent message not echoed by the feed within this time is dropped. */
const PENDING_TTL_MS = 90_000;

interface PendingSend { text: string; at: number }

async function inject(sessionId: string, text: string, raw = false): Promise<boolean> {
  try {
    const r = await fetch(`/api/sessions/${sessionId}/inject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, raw }),
    });
    return r.ok;
  } catch {
    return false;
  }
}

const Markdown = React.memo(function Markdown({ text }: { text: string }) {
  const html = useMemo(() => withViewStubs(text, renderMarkdown), [text]);
  return <div className={styles.markdown} dangerouslySetInnerHTML={{ __html: html }} />;
});

const Steps = React.memo(function Steps({ block, live = false }: {
  block: Extract<FeedBlock, { kind: 'steps' }>;
  /** The agent is working on this stretch right now: violet with moving
   *  dots, like the desktop's working state. One line, no details. */
  live?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open || !ref.current) return;
    const viewport = ref.current.closest<HTMLElement>('[data-conversation-scroll]');
    if (viewport) revealExpanded(ref.current, viewport);
  }, [open]);
  const failed = block.steps.filter(s => s.isError).length;
  return (
    <div className={styles.steps} ref={ref}>
      <button className={`${styles.stepsToggle} ${live ? styles.stepsLive : ''}`} aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span>{stepsLabel(block.steps.length)}</span>
        {live && <span className={styles.dots} aria-label="working"><span>.</span><span>.</span><span>.</span></span>}
        {failed > 0 && <span className={styles.stepsFailed}>{failed} failed</span>}
      </button>
      {open && (
        <ol className={styles.stepList}>
          {block.steps.map((step, i) => (
            <li key={i} className={`${styles.step} ${step.isError ? styles.stepError : ''}`}>
              <span className={styles.stepTool}>{step.tool}</span>
              <span className={styles.stepText}>{step.text}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
});

/** A skill's instructions or a compaction summary: one line naming it, tap to unfold. */
function HarnessText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={styles.harnessToggle} aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span className={styles.harnessChevron} aria-hidden>{open ? '▾' : '▸'}</span>
        {harnessLabel(text)}
      </button>
      {open && <div className={styles.harnessText}>{text}</div>}
    </>
  );
}

/** A long message of yours: its first line and size, tap to unfold. */
function LongText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={styles.harnessToggle} aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span className={styles.harnessChevron} aria-hidden>{open ? '▾' : '▸'}</span>
        <span className={styles.longTextLabel}>{longTextLabel(text)}</span>
        <span className={styles.longTextSize}>{longTextSize(text)}</span>
      </button>
      {open && <div className={styles.userText}>{text}</div>}
    </>
  );
}

const Block = React.memo(function Block({ block, assistantName, live = false }: { block: FeedBlock; assistantName: string; live?: boolean }) {
  if (block.kind === 'steps') return <Steps block={block} live={live} />;
  if (block.kind === 'note') return <div className={styles.note}>{block.text}</div>;
  const mine = block.kind === 'user';
  return (
    // `live`: the agent is working and this is the last thing on screen (no
    // tool row to show it). A dot in the corner, drawn over the padding, so it
    // comes and goes without moving anything.
    <article className={`${styles.message} ${mine ? styles.messageUser : styles.messageAssistant} ${live ? styles.messageLive : ''}`} data-msg={mine ? 'user' : 'assistant'} {...(mine ? {} : { 'data-ask-scope': '' })}>
      {/* The yellow bar already says whose message it is; no "You" line. */}
      {mine
        ? block.pending && <div className={styles.messageAuthor}><span className={styles.messagePending}>sending…</span></div>
        : <div className={styles.messageAuthor}>
            {assistantName}
            {block.kind === 'assistant' && block.speech && (
              <span className={styles.speechTag}>{block.speech === 'muted' ? '🔇 said aloud — muted' : '🔊 said aloud'}</span>
            )}
          </div>}
      {mine
        ? block.kind === 'user' && block.harness ? <HarnessText text={block.text} /> : isLongText(block.text) ? <LongText text={block.text} /> : <div className={styles.userText}>{block.text}</div>
        : <Markdown text={block.text} />}
    </article>
  );
});

function PermissionCard({ sessionId, promptText, isLimitPrompt }: {
  sessionId: string;
  promptText?: string;
  isLimitPrompt?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const respond = async (keys: string) => {
    setBusy(true);
    setFailed(false);
    const ok = await inject(sessionId, keys);
    setFailed(!ok);
    setBusy(false);
  };
  return (
    <section className={styles.card} aria-label="Permission request">
      <div className={styles.cardTitle}>{isLimitPrompt ? 'Limit reached' : 'The agent asks for permission'}</div>
      {promptText && <pre className={styles.cardText}>{promptText}</pre>}
      {failed && <div className={styles.cardError}>Could not send. Try again.</div>}
      {isLimitPrompt ? (
        <>
          <button className={styles.primaryBtn} disabled={busy} onClick={() => void respond('\r')}>Continue</button>
          <button className={styles.secondaryBtn} disabled={busy} onClick={() => void respond('\x03')}>Exit</button>
        </>
      ) : (
        <>
          <button className={styles.primaryBtn} disabled={busy} onClick={() => void respond('\r')}>Allow</button>
          <button className={styles.secondaryBtn} disabled={busy} onClick={() => void respond('\x1b[B\r')}>
            Allow for this session
          </button>
          <button className={styles.dangerBtn} disabled={busy} onClick={() => void respond('\x1b')}>Deny</button>
        </>
      )}
    </section>
  );
}

export function Conversation({ row, loading, connected, sendMessage, onBack, onAppMenu, appMenuOpen, starredSessions = NO_STARRED, onNavigateView, onSelectSession, onStarChanged }: {
  row: MobileSessionRow | null;
  loading: boolean;
  connected: boolean;
  sendMessage: (msg: object) => boolean;
  onBack: () => void;
  onAppMenu?: () => void;
  appMenuOpen?: boolean;
  starredSessions?: readonly MobileSessionRow[];
  onNavigateView?: (direction: -1 | 1) => void;
  onSelectSession?: (id: string) => void;
  onStarChanged?: (id: string, starred: boolean) => void;
}) {
  const session = row?.session;
  const routeId = row?.id ?? '';
  const feed = session?.activityFeed;

  // The snapshot carries only the last ~10 items. `retained` keeps what slides
  // out of that tail while the conversation is open; `older` is what was
  // fetched from before it. Without them a long turn loses its earlier
  // messages as new tool calls arrive.
  const retained = useRetainedFeed(session?.sessionId, feed);
  const [older, setOlder] = useState<ActivityItem[]>([]);
  const [olderDone, setOlderDone] = useState(false);
  const [olderLoading, setOlderLoading] = useState(false);
  const [shown, setShown] = useState(RENDER_WINDOW);
  const [pending, setPending] = useState<PendingSend[]>([]);
  const [atBottom, setAtBottom] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpen(false); };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [menuOpen]);
  const [notesOpen, setNotesOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [notesFilled, markNotes] = useNotesFilled(row?.session.sessionId, row?.roomCwd);
  const anyNotes = notesFilled.session || notesFilled.room || notesFilled.global;
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  /** Distance from the bottom to restore once older items have loaded. */
  const restoreRef = useRef<number | null>(null);
  const questionStage = useRef(0);
  /** Session the opening scroll position was set for (once per opening). */
  const positionedFor = useRef<string | null>(null);

  // A different session: back to the newest messages, nothing carried over.
  useEffect(() => {
    setPending([]);
    setOlder([]);
    setOlderDone(false);
    setShown(RENDER_WINDOW);
    stickRef.current = true;
    setAtBottom(true);
    questionStage.current = 0;
    setMenuOpen(false);
  }, [routeId]);

  const all = useMemo(() => [...older, ...retained, ...(feed ?? [])], [older, retained, feed]);
  const hiddenCount = Math.max(0, all.length - shown);
  const blocks = useMemo(() => buildFeed(hiddenCount > 0 ? all.slice(hiddenCount) : all), [all, hiddenCount]);

  const sessionIdForFetch = session?.sessionId;
  // A closed session comes with no feed at all: read its transcript from the
  // end ("everything before a moment in the future").
  const isClosed = session?.state === 'closed';
  const oldestTimestamp = all.find(it => it.timestamp)?.timestamp
    ?? (isClosed && feed === undefined ? FAR_FUTURE : undefined);
  const fetchOlder = useCallback(async (): Promise<void> => {
    if (!sessionIdForFetch || !oldestTimestamp || olderLoading || olderDone) return;
    setOlderLoading(true);
    try {
      const r = await fetch(`/api/sessions/${sessionIdForFetch}/activity-before?timestamp=${encodeURIComponent(oldestTimestamp)}&limit=${OLDER_PAGE}`);
      const data = await r.json() as { items?: ActivityItem[]; hasMore?: boolean };
      const items = data.items ?? [];
      if (items.length > 0) {
        setOlder(prev => [...items, ...prev]);
        setShown(n => n + items.length);
      }
      if (items.length === 0 || data.hasMore === false) setOlderDone(true);
    } catch {
      // Offline: the button stays, to try again.
    } finally {
      setOlderLoading(false);
    }
  }, [sessionIdForFetch, oldestTimestamp, olderLoading, olderDone]);

  // Opening a conversation with only the tail is too little to read: bring in
  // one page of what came before, once.
  const autoLoadedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!sessionIdForFetch || !oldestTimestamp || autoLoadedFor.current === sessionIdForFetch) return;
    autoLoadedFor.current = sessionIdForFetch;
    restoreRef.current = null;
    void fetchOlder();
  }, [sessionIdForFetch, oldestTimestamp, fetchOlder]);

  // A locally sent message shows at once and leaves when the feed echoes it.
  const userTexts = useMemo(() => {
    const set = new Set<string>();
    for (const b of blocks) if (b.kind === 'user') set.add(b.text.trim());
    return set;
  }, [blocks]);
  const pendingBlocks = useMemo<FeedBlock[]>(() => {
    const now = Date.now();
    return pending
      .filter(p => !userTexts.has(p.text.trim()) && now - p.at < PENDING_TTL_MS)
      .map(p => ({ kind: 'user', key: `p${p.at}`, text: p.text, pending: true }));
  }, [pending, userTexts]);

  // `ask:` chips already sent (echoed or still pending) show as used.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    markUsedAskLinks(el, new Set([...userTexts, ...pending.map(p => p.text.trim())]));
  }, [userTexts, pending, blocks]);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stickRef.current = true;
    setAtBottom(true);
  }, []);

  // New content keeps the view pinned to the end only while the reader is
  // already there — scrolling back to read must not be yanked away.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (restoreRef.current !== null) {
      // Older items just arrived above: keep what was on screen where it was.
      el.scrollTop = el.scrollHeight - restoreRef.current;
      restoreRef.current = null;
      return;
    }
    if (stickRef.current) el.scrollTop = el.scrollHeight;
  }, [blocks, pendingBlocks, session?.needsPermission, session?.pendingQuestion]);

  // Opening a conversation lands on your last message, with the reply below
  // it — read from its start, not from its last line. While the agent is
  // still working the view follows the end instead. Runs once per opening,
  // after the first page of older items is in (a prepend would move it).
  const busyNow = session ? isBusy(session) : false;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !sessionIdForFetch || positionedFor.current === sessionIdForFetch) return;
    if (blocks.length === 0 || olderLoading) return;
    if (oldestTimestamp && autoLoadedFor.current !== sessionIdForFetch) return;
    positionedFor.current = sessionIdForFetch;
    if (busyNow) return;
    const mine = el.querySelectorAll<HTMLElement>('[data-msg="user"]');
    const last = mine[mine.length - 1];
    if (!last) return;
    el.scrollTop = Math.max(0, el.scrollTop + last.getBoundingClientRect().top - el.getBoundingClientRect().top - 8);
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD;
    setAtBottom(stickRef.current);
  }, [blocks, olderLoading, oldestTimestamp, sessionIdForFetch, busyNow]);

  // Two jump buttons, each shown only when it would take you somewhere, and
  // only while you scroll — they sit on top of the text, so they leave
  // shortly after you stop. ↑ goes to the start of the message you are in the
  // middle of (long replies); ↓ goes to the latest.
  const [navVisible, setNavVisible] = useState(false);
  const [startOfCurrent, setStartOfCurrent] = useState<number | null>(null);
  const navTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (navTimer.current) clearTimeout(navTimer.current); }, []);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD;
    stickRef.current = near;
    setAtBottom(near);
    // The message whose top is above the viewport and still covers it.
    const viewTop = el.getBoundingClientRect().top;
    let start: number | null = null;
    for (const msg of el.querySelectorAll<HTMLElement>('[data-msg]')) {
      const r = msg.getBoundingClientRect();
      if (r.top >= viewTop) break;
      if (r.bottom > viewTop + 80 && r.top < viewTop - 60) start = el.scrollTop + r.top - viewTop - 8;
    }
    setStartOfCurrent(start);
    if (navTimer.current) clearTimeout(navTimer.current);
    setNavVisible(true);
    navTimer.current = setTimeout(() => setNavVisible(false), JUMP_VISIBLE_MS);
  }, []);

  const jumpToStart = useCallback(() => {
    const el = scrollRef.current;
    if (!el || startOfCurrent === null) return;
    el.scrollTop = Math.max(0, startOfCurrent);
    stickRef.current = false;
  }, [startOfCurrent]);

  // Revealing older items must not move what is on screen.
  const showOlder = useCallback(() => {
    const el = scrollRef.current;
    restoreRef.current = el ? el.scrollHeight - el.scrollTop : null;
    stickRef.current = false;
    // Items already here but not rendered come first; then the server.
    if (hiddenCount > 0) setShown(n => n + RENDER_WINDOW);
    else void fetchOlder();
  }, [hiddenCount, fetchOlder]);

  const send = useCallback((text: string): boolean => {
    if (!session) return false;
    const sent = sendMessage({ type: 'terminal:inject', sessionId: routeId, text, extraEnter: text.includes('@') });
    if (sent) {
      setPending(prev => [...prev, { text, at: Date.now() }]);
      stickRef.current = true;
    }
    return sent;
  }, [session, routeId, sendMessage]);

  // `ask:` chips in agent messages send their prompt at once.
  const onAskClick = useCallback((e: React.MouseEvent) => {
    // A view stub's "show": the views live in the details sheet here.
    const viewId = clickedViewGo(e.target);
    if (viewId) {
      e.preventDefault();
      // Restore first if it was closed; the sheet then lists it.
      void showOrRestoreView(viewId, { overlordId: session?.overlordId, views: session?.views }, e.target as Element, { focus: false })
        .then(r => { if (r !== 'gone') setDetailsOpen(true); });
      return;
    }
    const prompt = clickedAskPrompt(e.target);
    if (!prompt) return;
    e.preventDefault();
    send(prompt);
  }, [send, session]);

  const stop = useCallback(() => {
    if (session) void inject(session.sessionId, '\x1b', true);
  }, [session]);

  // Close ends the agent's process; the conversation stays, as a closed
  // session that can be resumed. Archive takes it out of the room.
  // Still working → ask first: now, or when it finishes.
  const closeSession = useCallback(() => {
    if (!session) return;
    const sessionId = session.sessionId;
    requestStop(session, { sessionId, name: session.proposedName, action: 'close', now: () => sendMessage({ type: 'session:close', sessionId }) });
  }, [session, sendMessage]);
  const archiveSession = useCallback(async () => {
    if (!session) return;
    const sessionId = session.sessionId;
    requestStop(session, {
      sessionId, name: session.proposedName, action: 'archive',
      now: () => { void fetch(`/api/archive/${sessionId}`, { method: 'POST' }).catch(() => { /* offline */ }).then(() => onBack()); },
    });
  }, [session, onBack]);

  // Resume: same message as the desktop's resume button. `resuming` holds the
  // button until the snapshot shows the session live again.
  const [resuming, setResuming] = useState(false);
  const closed = session?.state === 'closed';
  useEffect(() => { if (!closed) setResuming(false); }, [closed]);
  const resume = useCallback(() => {
    if (!session) return;
    const sent = sendMessage({ type: 'terminal:resume', resumeSessionId: session.sessionId, cwd: session.cwd, cols: 120, rows: 30 });
    if (sent) setResuming(true);
  }, [session, sendMessage]);

  if (!row || !session) {
    return (
      <div className={styles.conversation}>
        <p className={styles.empty}>{loading ? 'Loading session…' : 'This session no longer exists.'}</p>
        <footer className={`${styles.composer} ${styles.emptySessionFooter}`}>
          <button className={styles.sessionNav} onClick={onBack} aria-label="Back to sessions">← Sessions</button>
        </footer>
      </div>
    );
  }

  const assistantName = assistantDisplayName(session.provider);
  const question = session.pendingQuestion && !session.questionStale ? session.pendingQuestion : null;
  const busy = isBusy(session);

  return (
    // The role and label are what useMarkSeenOnOpen watches for interaction.
    <div className={styles.conversation} role="dialog" aria-label="Session details">
      <header className={styles.sessionHeading}>
        <AppMenuButton onOpen={onAppMenu} expanded={appMenuOpen} />
        <div className={styles.sessionHeadingText}>
          <h1 className={styles.sessionTitle}>{row.name}</h1>
          <div className={styles.sessionSubtitle}>
            <span className={styles.bottomRoom}>{row.roomName}</span>
            <StatusBadge status={row.status} detail={row.statusDetail} />
          </div>
        </div>
        <SessionStarButton key={session.sessionId} sessionId={session.sessionId} starred={!!session.starred} onConfirmed={onStarChanged} />
        <PendingStopPill sessionId={session.sessionId} pending={session.pendingStop} />
      </header>
      <div className={styles.conversationViewport}>

      <div className={styles.scroll} data-conversation-scroll ref={scrollRef} onScroll={onScroll} onClick={onAskClick}>
        {(hiddenCount > 0 || (!olderDone && oldestTimestamp !== undefined)) && (
          <button className={styles.olderBtn} onClick={showOlder} disabled={olderLoading}>
            {olderLoading ? 'Loading…' : 'Show earlier'}
          </button>
        )}
        {feed === undefined && all.length === 0 && !olderDone && <p className={styles.empty}>Loading conversation…</p>}
        {(feed !== undefined || olderDone) && blocks.length === 0 && pendingBlocks.length === 0 && (
          <p className={styles.empty}>No messages in this session yet.</p>
        )}
        {/* While the agent works, the last thing on screen carries the working
            sign: a steps row turns violet; a message gets a violet dot. */}
        {blocks.map((block, i) => (
          <Block key={block.key} block={block} assistantName={assistantName}
            live={busy && pendingBlocks.length === 0 && i === blocks.length - 1} />
        ))}
        {pendingBlocks.map((block, i) => (
          <Block key={block.key} block={block} assistantName={assistantName}
            live={busy && i === pendingBlocks.length - 1} />
        ))}
        {question?.preamble && (
          <article className={`${styles.message} ${styles.messageAssistant}`}>
            <div className={styles.messageAuthor}>{assistantName}</div>
            <Markdown text={question.preamble} />
          </article>
        )}
        {question && (
          <section className={styles.card} aria-label="Question">
            <div className={styles.cardTitle}>Question for you</div>
            <QuestionPrompt
              key={`${session.sessionId}-q`}
              sessionId={session.sessionId}
              questionSet={question}
              initialStage={questionStage.current}
              onStageChange={stage => { questionStage.current = stage; }}
              styles={questionStyles}
            />
          </section>
        )}
        {session.needsPermission && (
          <PermissionCard
            sessionId={session.sessionId}
            promptText={session.permissionPromptText}
            isLimitPrompt={session.isLimitPrompt}
          />
        )}
      </div>

      {navVisible && (startOfCurrent !== null || !atBottom) && (
        <div className={styles.jumpNav}>
          {startOfCurrent !== null && (
            <button className={styles.jumpUp} onClick={jumpToStart} aria-label="Jump to the start of this message">↑</button>
          )}
          {!atBottom && (
            <button className={styles.toBottom} onClick={scrollToBottom} aria-label="Jump to the latest message">↓</button>
          )}
        </div>
      )}

      </div>
      {/* Rarely used actions live here, off the composer row. */}
      {menuOpen && (
        <div className={styles.sheetBackdrop} onClick={() => setMenuOpen(false)}>
          <div className={`${styles.sheet} ${styles.actionSheet}`} role="menu" aria-label="Session actions" onClick={e => e.stopPropagation()}>
            <div className={styles.actionHeader}>
              <span className={styles.actionTitle}>{row.name}</span>
              <button className={styles.actionDismiss} aria-label="Close menu" onClick={() => setMenuOpen(false)}>×</button>
            </div>
            <div className={styles.actionQuick}>
              <button className={styles.actionTile} role="menuitem"
                onClick={() => { setMenuOpen(false); setNotesOpen(true); }}>
                <span aria-hidden="true">✎</span> Notes{anyNotes && <span className={styles.notesDot} aria-label="has notes" />}
              </button>
              <button className={styles.actionTile} role="menuitem"
                onClick={() => { setMenuOpen(false); setDetailsOpen(true); }}>
                <span aria-hidden="true">ⓘ</span> Details
              </button>
            </div>
            <div className={styles.actionDivider} role="separator" />
            {!closed && busy && (
              <button className={`${styles.actionRow} ${styles.actionDanger}`} role="menuitem"
                onClick={() => { stop(); setMenuOpen(false); }}>
                <span className={styles.actionIcon} aria-hidden="true">■</span> Stop agent
              </button>
            )}
            {!closed && (
              <button className={`${styles.actionRow} ${styles.actionDanger}`} role="menuitem"
                onClick={() => { closeSession(); setMenuOpen(false); }}>
                <span className={styles.actionIcon} aria-hidden="true">×</span> Close session
              </button>
            )}
            <button className={`${styles.actionRow} ${styles.actionDanger}`} role="menuitem"
              onClick={() => { setMenuOpen(false); void archiveSession(); }}>
              <span className={styles.actionIcon} aria-hidden="true">▤</span> Archive session
            </button>
          </div>
        </div>
      )}

      {detailsOpen && (
        <DetailsSheet id={session.overlordId ?? session.sessionId} onClose={() => setDetailsOpen(false)} onSend={send} />
      )}

      {notesOpen && (
        <NotesSheet sessionId={session.sessionId} cwd={row.roomCwd}
          roomName={row.roomName} filled={notesFilled} onEdit={markNotes} onClose={() => setNotesOpen(false)} />
      )}

      {closed ? (
        <footer className={styles.composer}>
          <div className={styles.composerActions}>
            <button className={styles.sendBtn} disabled={!connected || resuming} onClick={resume}>
              {resuming ? 'Resuming…' : 'Resume session'}
            </button>
          </div>
        </footer>
      ) : (
        <Composer
          key={routeId}
          draftKey={routeId}
          connected={connected}
          compacting={session.isCompacting === true}
          onSend={send}
        />
      )}
      <SessionNavigation row={row} starred={starredSessions} onNavigate={onNavigateView} onSelect={onSelectSession}
        onBack={onBack} onMore={() => setMenuOpen(true)} menuOpen={menuOpen} />
    </div>
  );
}
