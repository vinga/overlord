import React, { useEffect, useState, useMemo, useCallback, useSyncExternalStore } from 'react';
import type { WorkerState, ActivityItem, Subagent, PendingQuestionSet, BackgroundProgress, RoomAnswerHead, SessionView } from '../../types';
import { ProgressCard } from '../ProgressCard';
import styles from '../DetailPanel.module.css';
import { QuestionPrompt } from '../QuestionPrompt';
import { useSessionQuestions, setQuestionStar, isQuestionText } from '../../lib/questions';
import { speechWasMuted } from '../../lib/sessionSpeechMute';
import { ToolEntry } from './ToolEntry';
import { ViewChips } from './ViewChips';
import { PinAnswerButton } from './PinAnswerButton';
import { buildSegments } from './feedModel';
import { renderMarkdown } from './markdown';
import { FoldedHarnessText, FoldedLongText, UserMessageContent } from './messageParts';
import { harnessHead, isHarnessText } from '../../lib/harnessText';
import { isLongText } from '../../lib/longText';
import { QuestionEntry, parseTaskNotification, questionInputToSet } from './questions';
import { trimPath } from './statusParts';

export function formatFeedTimestamp(iso?: string): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (isNaN(date.getTime())) return null;
  const now = new Date();
  const isToday = date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (isToday) return `${hh}:${mm}`;
  const dd = String(date.getDate()).padStart(2, '0');
  const mon = String(date.getMonth() + 1).padStart(2, '0');
  return `${dd}.${mon}.${date.getFullYear()} ${hh}:${mm}`;
}

/** "just now", "5 min ago", "2 h 5 min ago", "3 d ago". */
export function formatAgo(iso: string, now: number = Date.now()): string | null {
  const t = new Date(iso).getTime();
  if (isNaN(t)) return null;
  const min = Math.max(0, Math.floor((now - t) / 60_000));
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h} h ${min % 60} min ago` : `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

// One shared 30 s clock for every visible bubble time, so "N min ago"
// stays current without re-rendering the feed.
let agoNow = Date.now();
const agoListeners = new Set<() => void>();
let agoTimer: ReturnType<typeof setInterval> | null = null;
function subscribeAgo(cb: () => void) {
  agoListeners.add(cb);
  if (!agoTimer) agoTimer = setInterval(() => { agoNow = Date.now(); agoListeners.forEach(l => l()); }, 30_000);
  return () => {
    agoListeners.delete(cb);
    if (agoListeners.size === 0 && agoTimer) { clearInterval(agoTimer); agoTimer = null; }
  };
}

/** Bubble time: "14:32, 5 min ago". */
function FeedTime({ iso }: { iso: string }) {
  useSyncExternalStore(subscribeAgo, () => agoNow); // re-render on the tick
  const abs = formatFeedTimestamp(iso);
  const ago = formatAgo(iso);
  return <>{abs}{ago && `, ${ago}`}</>;
}

export interface FeedSegmentsProps {
  feed: ActivityItem[];
  roleLabel: (role: string) => string;
  ideName?: string;
  sessionState?: WorkerState;
  styles: Record<string, string>;
  isPty?: boolean;
  cwd?: string;
  subagents?: Subagent[];
  onSelectSubagent?: (agentId: string) => void;
  scrollTargetTs?: string;
  // When set, a pending (unanswered) AskUserQuestion in the feed renders as an
  // interactive prompt that injects the choice into this session's TUI.
  questionSessionId?: string;
  questionStageRef?: React.MutableRefObject<Map<string, number>>;
  onQuestionDismissedToChat?: () => void;
  /** Server says the live screen has no AskUserQuestion menu — the pending question
   *  in the transcript can no longer be answered by injecting keystrokes. */
  questionStale?: boolean;
  /** The menu as read off the live screen (caret row, ticks, typed text). Answers a
   *  pending transcript question instead of its static tool input when present. */
  liveQuestion?: PendingQuestionSet;
  /** Tag user messages so useStickyUserMessage can pin them. Only the two
   *  top-level feeds set this — inline subagent feeds nest inside the same
   *  scroll container and their prompts aren't the user's. */
  markUserMessages?: boolean;
  /** Main session feed only: your messages get a star toggle (Q&A tab) and
   *  question / starred markers for the questions-only sticky nav. */
  starSessionId?: string;
  /** Main session feed only: answers get a pin button; `views` tells which are pinned. */
  pinOverlordId?: string;
  views?: readonly SessionView[];
  roomAnswers?: readonly RoomAnswerHead[];
  roomCwd?: string;
  /** Background-command progress cards by launching toolUseId (top-level feed only). */
  progressCards?: Map<string, BackgroundProgress>;
  progressSessionId?: string;
}

/** User-role transcript entries the harness generates on your behalf — command
 *  echoes, compact continuations, hook output. They read as "user" in the JSONL
 *  but pinning one as "what you asked" would be a lie. */
export const SYNTHETIC_USER_PREFIXES = [
  '<environment_details',
  '<local-command',
  '<command-name>',
  '<bash-input>',
  '<bash-stdout>',
  '<system-reminder',
  '<user-prompt-submit-hook',
  'Caveat: The messages below',
  'This session is being continued from a previous conversation',
  'Continue from where you left off.',
];

export function isSyntheticUserContent(content: string): boolean {
  const head = harnessHead(content);
  return SYNTHETIC_USER_PREFIXES.some(p => head.startsWith(p));
}

/** DOM markers for the pinned-message header. Returns undefined for entries
 *  that aren't things the user typed (skill preambles, empty/system content). */
export function userMsgAttrs(item: ActivityItem, segIdx: number, isSkillDef: boolean, starred?: ReadonlySet<string>): Record<string, string> | undefined {
  if (item.role !== 'user' || isSkillDef) return undefined;
  if (!item.content || isSyntheticUserContent(item.content)) return undefined;
  const firstLine = item.content.split('\n').find(l => l.trim().length > 0)?.trim();
  if (!firstLine) return undefined;
  return {
    'data-user-msg': item.timestamp ?? `seg:${segIdx}`,
    'data-user-text': firstLine.length > 300 ? `${firstLine.slice(0, 300)}…` : firstLine,
    // Questions-only sticky nav and the Q&A tab key off these.
    ...(isQuestionText(item.content) ? { 'data-user-question': '1' } : {}),
    ...(item.timestamp && starred?.has(item.timestamp) ? { 'data-user-starred': '1' } : {}),
  };
}

/** Plain-text transcript of the user/assistant messages, for "Copy conversation". */
export function conversationText(feed: ActivityItem[]): string {
  return feed
    .filter(i => i.kind === 'message' && (i.role === 'user' || i.role === 'assistant'))
    .map(i => `[${i.role?.toUpperCase()}]\n${i.content ?? ''}`)
    .join('\n\n---\n\n');
}

export function FeedSegments({ feed, roleLabel, ideName, sessionState, styles, isPty, cwd, subagents, onSelectSubagent, scrollTargetTs, questionSessionId, questionStageRef, onQuestionDismissedToChat, questionStale, liveQuestion, markUserMessages, starSessionId, pinOverlordId, views, roomAnswers, roomCwd, progressCards, progressSessionId }: FeedSegmentsProps) {
  const { starred } = useSessionQuestions(starSessionId);
  const segments = useMemo(() => buildSegments(feed), [feed]);
  // Feed positions shift when older messages or timestamped overlays arrive.
  // Result/input text can change while a tool runs, so neither belongs in its key.
  const itemKeys = useMemo(() => {
    const counts = new Map<string, number>();
    const keys = new Map<ActivityItem, string>();
    for (const item of feed) {
      const base = JSON.stringify([item.timestamp, item.kind, item.role, item.toolName]);
      const n = counts.get(base) ?? 0;
      counts.set(base, n + 1);
      keys.set(item, `${base}:${n}`);
    }
    return keys;
  }, [feed]);
  const groupKey = useCallback((items: ActivityItem[]) => `tools:${itemKeys.get(items[0])}`, [itemKeys]);
  const [expandedToolGroups, setExpandedToolGroups] = useState<Set<string>>(new Set());
  // Interacting with a tool pins its group open, including once a reply arrives.
  const keepToolOpen = (key: string) => (event: React.MouseEvent) => {
    if (!(event.target as HTMLElement).closest('button')) return;
    setExpandedToolGroups(prev => prev.has(key) ? prev : new Set(prev).add(key));
  };
  // The in-flight group is expanded by default; this records an explicit collapse of it.
  const [collapsedToolGroups, setCollapsedToolGroups] = useState<Set<string>>(new Set());

  // Auto-expand any multi-tool group that contains the scroll target so its
  // children are in the DOM and the scroll handler can find them.
  useEffect(() => {
    if (!scrollTargetTs) return;
    const toExpand: string[] = [];
    segments.forEach(seg => {
      if (seg.type === 'toolGroup' && seg.items.length > 1 &&
          seg.items.some(t => t.timestamp === scrollTargetTs)) {
        toExpand.push(groupKey(seg.items));
      }
    });
    if (toExpand.length === 0) return;
    setExpandedToolGroups(prev => {
      const next = new Set(prev);
      for (const idx of toExpand) next.add(idx);
      return next;
    });
  }, [scrollTargetTs, segments, groupKey]);
  const [expandedDiffs, setExpandedDiffs] = useState<Set<string>>(new Set());
  const [rawSegments, setRawSegments] = useState<Set<number>>(new Set());
  const [copiedBubble, setCopiedBubble] = useState<number | null>(null);
  // Thinking is expanded by default — it carries real insight; the toggle collapses.
  const [collapsedThinking, setCollapsedThinking] = useState<Set<number>>(new Set());
  const [expandedArgs, setExpandedArgs] = useState<Set<string>>(new Set());
  const [expandedResults, setExpandedResults] = useState<Set<string>>(new Set());
  const [expandedInlineAgents, setExpandedInlineAgents] = useState<Set<string>>(new Set());
  // Keyed by message content so state survives UserMessageContent remounts
  const [expandedImagesMap, setExpandedImagesMap] = useState<Map<string, Set<number>>>(new Map());
  const toggleImage = useCallback((contentKey: string, idx: number) => {
    setExpandedImagesMap(prev => {
      const next = new Map(prev);
      const set = new Set(next.get(contentKey) ?? []);
      if (set.has(idx)) set.delete(idx); else set.add(idx);
      next.set(contentKey, set);
      return next;
    });
  }, []);

  return (
    <>
      {segments.map((seg, segIdx) => {
        const segKey = seg.type === 'toolGroup' ? groupKey(seg.items)
          : seg.type === 'progress' ? `progress:${seg.toolUseId}` : itemKeys.get(seg.item)!;
        if (seg.type === 'progress') {
          const card = progressCards?.get(seg.toolUseId);
          if (!card || !progressSessionId) return null;
          // Running cards are pinned in the dock above the composer; their feed spot is a one-liner.
          return <ProgressCard key={segKey} card={card} sessionId={progressSessionId} variant={card.status === 'running' ? 'line' : 'inline'} />;
        }
        if (seg.type === 'question') {
          // Pending (unanswered, live in the TUI) → interactive prompt that injects
          // the choice. Answered, or stale (TUI no longer on the menu) → read-only.
          const isPending = !seg.item.resultJson;
          const qSet = isPending && !questionStale ? (liveQuestion ?? questionInputToSet(seg.item.inputJson)) : null;
          if (isPending && qSet && questionSessionId && questionStageRef) {
            return (
              <div key={segKey} data-ts={seg.item.timestamp} style={{ display: 'contents' }}>
                <QuestionPrompt
                  key={questionSessionId + '-q'}
                  sessionId={questionSessionId}
                  questionSet={qSet}
                  initialStage={questionStageRef.current.get(questionSessionId) ?? 0}
                  onStageChange={(s) => { questionStageRef.current.set(questionSessionId, s); }}
                  onDismissedToChat={onQuestionDismissedToChat}
                  styles={styles}
                />
              </div>
            );
          }
          return <div key={segKey} data-ts={seg.item.timestamp} style={{ display: 'contents' }}><QuestionEntry item={seg.item} styles={styles} stale={isPending && questionStale} /></div>;
        }
        if (seg.type === 'compact') {
          const meta = seg.item.compactMeta;
          const tokens = meta?.preTokens ? meta.preTokens.toLocaleString() : null;
          // For PTY-sourced items, extract the parenthesized info from content (e.g. "2m 1s · ↑ 698 tokens")
          const ptyMeta = !meta && seg.item.content
            ? seg.item.content.match(/\(([^)]+)\)/)?.[1] ?? null
            : null;
          return (
            <div key={segKey} className={styles.compactDivider} data-ts={seg.item.timestamp}>
              <span className={styles.compactDividerLabel}>
                ✦ Compacted{meta?.trigger === 'manual' ? ' (manual)' : ''}{tokens ? ` · ${tokens} tokens` : ''}{ptyMeta ? ` · ${ptyMeta}` : ''}
              </span>
            </div>
          );
        }
        if (seg.type === 'speech') {
          // What the agent said with `say` reads as its reply — muted (or cut
          // off by muting) or heard aloud.
          const t = seg.item.timestamp ? new Date(seg.item.timestamp) : null;
          const silenced = speechWasMuted(seg.item);
          return (
            <div key={segKey} data-ts={seg.item.timestamp} className={`${styles.transcriptEntry} ${styles.role_assistant}`}>
              <div className={`${styles.transcriptBubble} ${styles.speechBubble}`}>
                <div className={styles.speechHeader} title={silenced ? "Said with `say` while agents' voice was muted" : 'Said aloud with `say`'}>
                  <span aria-hidden>{silenced ? '🔇' : '🔊'}</span> {silenced ? 'said aloud — muted' : 'said aloud'}
                  {t && <span className={styles.speechTime}>{t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
                </div>
                <div className={styles.speechText}>{seg.item.content}</div>
              </div>
            </div>
          );
        }
        if (seg.type === 'summary') {
          // Generated aside by the server's hidden worker — not the agent's reply.
          const t = seg.item.timestamp ? new Date(seg.item.timestamp) : null;
          return (
            <div key={segKey} data-ts={seg.item.timestamp} className={`${styles.transcriptEntry} ${styles.role_assistant}`}>
              <div className={`${styles.transcriptBubble} ${styles.summaryBubble}`}>
                <div className={styles.speechHeader} title="Generated aside from the transcript — the agent was not prompted">
                  <span aria-hidden>📋</span> Summary — generated aside
                  {t && <span className={styles.speechTime}>{t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
                </div>
                <div className={styles.markdownContent} dangerouslySetInnerHTML={{ __html: renderMarkdown(seg.item.content.trimEnd()) }} />
              </div>
            </div>
          );
        }
        if (seg.type === 'recap') {
          return (
            <div key={segKey} className={styles.recapBlock} data-ts={seg.item.timestamp}>
              <span className={styles.recapLabel}>✳ recap</span>
              <span className={styles.recapText}>{seg.item.content}</span>
            </div>
          );
        }
        if (seg.type === 'thinking') {
          const isExpanded = !collapsedThinking.has(segIdx);
          if (seg.item.isRedacted) {
            return (
              <div key={segKey} className={styles.thinkingBlock} data-ts={seg.item.timestamp}>
                <span className={styles.thinkingRedacted}>🔒 Thinking redacted</span>
              </div>
            );
          }
          if (seg.item.visible) {
            // Visible narration (Fable / Mythos): the TUI prints this inline as
            // dim text, so mirror that — no toggle, nothing hidden.
            return (
              <div key={segKey} className={`${styles.thinkingBlock} ${styles.thinkingNarration}`} data-ts={seg.item.timestamp}>
                <div
                  className={`${styles.markdownContent} ${styles.thinkingNarrationText}`}
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(seg.item.content.trim()) }}
                />
              </div>
            );
          }
          return (
            <div key={segKey} className={styles.thinkingBlock} data-ts={seg.item.timestamp}>
              <button
                className={styles.thinkingToggle}
                onClick={() => setCollapsedThinking(prev => {
                  const next = new Set(prev);
                  if (next.has(segIdx)) next.delete(segIdx); else next.add(segIdx);
                  return next;
                })}
              >
                <span className={styles.thinkingIcon}>💭</span>
                <span>{isExpanded ? 'Hide thinking' : 'Show thinking'}</span>
                <span className={styles.thinkingChevron}>{isExpanded ? '▴' : '▾'}</span>
              </button>
              {isExpanded && (seg.item.content.trim() ? (
                <div
                  className={`${styles.markdownContent} ${styles.thinkingContent}`}
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(seg.item.content.trimEnd()) }}
                />
              ) : (
                <div className={styles.thinkingContent}><em>Empty</em></div>
              ))}
            </div>
          );
        }
        if (seg.type === 'message') {
          const notification = seg.item.role === 'user' ? parseTaskNotification(seg.item.content) : null;
          if (notification?.monitor) {
            // Monitor notice: name the watch, then show the event payload itself —
            // the summary alone ("Monitor event: …") hides what actually happened.
            const { description, kind, event } = notification.monitor;
            const icon = kind === 'event' ? '◉' : kind === 'ended' ? '■' : '◷';
            const verb = kind === 'event' ? 'event' : kind === 'ended' ? 'stream ended' : 'expired';
            return (
              <div key={segKey} data-ts={seg.item.timestamp} className={`${styles.systemNotification} ${styles.monitorNotification} ${kind !== 'event' ? styles.monitorNotificationDone : ''}`}>
                <div className={styles.monitorNotificationHead}>
                  <span className={`${styles.systemNotificationIcon} ${styles.monitorNotificationIcon}`}>{icon}</span>
                  <span className={styles.systemNotificationText}>
                    Monitor <span className={styles.monitorNotificationName}>{description}</span> · {verb}
                  </span>
                  {seg.item.timestamp && (
                    <span className={styles.monitorNotificationTime}>{formatFeedTimestamp(seg.item.timestamp)}</span>
                  )}
                </div>
                {event && <div className={styles.monitorNotificationEvent}>{event}</div>}
              </div>
            );
          }
          if (notification) {
            const icon = notification.status === 'completed' ? '✓' : notification.status === 'error' ? '✗' : '●';
            return (
              <div key={segKey} className={styles.systemNotification}>
                <span className={styles.systemNotificationIcon}>{icon}</span>
                <span className={styles.systemNotificationText}>{notification.summary}</span>
              </div>
            );
          }
          const isRaw = rawSegments.has(segIdx);
          const prevSeg = segIdx > 0 ? segments[segIdx - 1] : null;
          const isAfterTools = seg.item.role === 'user' && prevSeg?.type === 'toolGroup';
          // Skill preambles and compaction summaries: long harness text, folded to one line.
          const isSkillDef = seg.item.role === 'user' && isHarnessText(seg.item.content);
          const isLong = seg.item.role === 'user' && !seg.item.teammateId && isLongText(seg.item.content);
          const capped = isAfterTools && !isLong;
          return (
            <div
              key={segKey}
              data-ts={seg.item.timestamp}
              {...(markUserMessages ? userMsgAttrs(seg.item, segIdx, isSkillDef, starred) : undefined)}
              className={`${styles.transcriptEntry} ${styles[`role_${seg.item.role}`]} ${seg.item.pending ? styles.pendingMessage : ''}`}
            >
              {seg.item.pending && <span className={styles.pendingBadge}>queued</span>}
              {isSkillDef ? (
                <FoldedHarnessText content={seg.item.content ?? ''}>
                  <UserMessageContent
                    content={seg.item.content}
                    styles={styles}
                    expandedImages={expandedImagesMap.get(seg.item.content ?? '') ?? new Set()}
                    onToggleImage={(idx) => toggleImage(seg.item.content ?? '', idx)}
                  />
                  {seg.item.timestamp && (
                    <span className={`${styles.feedTimestamp} ${styles.feedTimestampUser}`}>
                      <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor" style={{ marginRight: 3, verticalAlign: -1 }}>
                        <path d="M8 0a8 8 0 110 16A8 8 0 018 0zm0 1.5a6.5 6.5 0 100 13 6.5 6.5 0 000-13zM8 3a.75.75 0 01.75.75v3.69l2.28 2.28a.75.75 0 01-1.06 1.06l-2.5-2.5A.75.75 0 017.25 8V3.75A.75.75 0 018 3z"/>
                      </svg>
                      <FeedTime iso={seg.item.timestamp} />
                    </span>
                  )}
                </FoldedHarnessText>
              ) : (
              <div className={`${styles.transcriptBubble} ${capped ? styles.transcriptBubbleCompact : ''} ${seg.item.teammateId ? styles.transcriptBubbleTeammate : ''}`}>
                {seg.item.role === 'assistant' || seg.item.role === 'user' ? (
                  <>
                    {/* The long-message scroll lives on this inner box, not the bubble:
                        a scrolling bubble would clip the tools on its top edge. */}
                    <div className={capped ? styles.transcriptBubbleScroll : undefined}>
                    {/* A relayed prompt did not come from the user — say who sent it.
                        `content` is already the unwrapped body (see parseTeammateMessage). */}
                    {seg.item.teammateId && (
                      <div className={styles.teammateRelayHeader}>
                        <span className={styles.teammateRelayIcon}>⇄</span>
                        from teammate <span className={styles.teammateRelayId}>{seg.item.teammateId}</span>
                      </div>
                    )}
                    {isRaw ? (
                      <pre className={styles.rawContent}>{seg.item.content}</pre>
                    ) : isLong ? (
                      <FoldedLongText content={seg.item.content}>
                        <UserMessageContent
                          content={seg.item.content}
                          styles={styles}
                          expandedImages={expandedImagesMap.get(seg.item.content ?? '') ?? new Set()}
                          onToggleImage={(idx) => toggleImage(seg.item.content ?? '', idx)}
                        />
                      </FoldedLongText>
                    ) : seg.item.role === 'user' ? (
                      <UserMessageContent
                        content={seg.item.content}
                        styles={styles}
                        expandedImages={expandedImagesMap.get(seg.item.content ?? '') ?? new Set()}
                        onToggleImage={(idx) => toggleImage(seg.item.content ?? '', idx)}
                      />
                    ) : (
                      <div
                        className={styles.markdownContent}
                        data-ask-scope=""
                        dangerouslySetInnerHTML={{ __html: renderMarkdown(seg.item.content.trimEnd()) }}
                      />
                    )}
                    {seg.item.contentTruncated && (
                      <div className={styles.truncatedNotice}>
                        message truncated — open the terminal for the full text
                      </div>
                    )}
                    </div>
                    {starSessionId && seg.item.role === 'user' && seg.item.timestamp && !seg.item.pending && !isSyntheticUserContent(seg.item.content ?? '') && (() => {
                      const ts = seg.item.timestamp;
                      const isStarred = starred.has(ts);
                      return (
                        <button
                          className={`${styles.rawToggle} ${styles.starBubbleBtn}`}
                          data-on={isStarred || undefined}
                          onClick={() => setQuestionStar(starSessionId, ts, !isStarred)}
                          title={isStarred ? 'Unstar' : 'Star — keep it in the Q&A list'}
                          aria-label={isStarred ? 'Unstar message' : 'Star message'}
                          aria-pressed={isStarred}
                        >
                          <svg width="10" height="10" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8l1.85 3.9 4.25.5-3.15 2.9.85 4.2L8 11.2l-3.8 2.1.85-4.2L1.9 6.2l4.25-.5z" fill={isStarred ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" /></svg>
                        </button>
                      );
                    })()}
                    {pinOverlordId && seg.item.role === 'assistant' && seg.item.timestamp && !seg.item.pending && (
                      <PinAnswerButton overlordId={pinOverlordId} timestamp={seg.item.timestamp} markdown={seg.item.content} views={views} roomAnswers={roomAnswers} roomCwd={roomCwd} />
                    )}
                    <button
                      className={`${styles.rawToggle} ${styles.copyBubbleBtn}`}
                      onClick={() => {
                        navigator.clipboard.writeText(seg.item.content ?? '');
                        setCopiedBubble(segIdx);
                        setTimeout(() => setCopiedBubble(null), 1500);
                      }}
                      title="Copy message"
                    >
                      {copiedBubble === segIdx ? (
                        <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor"><path d="M13.78 4.22a.75.75 0 010 1.06l-7.25 7.25a.75.75 0 01-1.06 0L2.22 9.28a.75.75 0 011.06-1.06L6 10.94l6.72-6.72a.75.75 0 011.06 0z"/></svg>
                      ) : (
                        <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor"><path d="M0 6.75C0 5.784.784 5 1.75 5h1.5a.75.75 0 010 1.5h-1.5a.25.25 0 00-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 00.25-.25v-1.5a.75.75 0 011.5 0v1.5A1.75 1.75 0 019.25 16h-7.5A1.75 1.75 0 010 14.25v-7.5z"/><path d="M5 1.75C5 .784 5.784 0 6.75 0h7.5C15.216 0 16 .784 16 1.75v7.5A1.75 1.75 0 0114.25 11h-7.5A1.75 1.75 0 015 9.25v-7.5zm1.75-.25a.25.25 0 00-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 00.25-.25v-7.5a.25.25 0 00-.25-.25h-7.5z"/></svg>
                      )}
                    </button>
                    <button
                      className={styles.rawToggle}
                      onClick={() => setRawSegments(prev => {
                        const next = new Set(prev);
                        if (next.has(segIdx)) next.delete(segIdx); else next.add(segIdx);
                        return next;
                      })}
                      title={isRaw ? 'Show formatted' : 'Show raw text'}
                    >
                      {isRaw ? 'md' : 'raw'}
                    </button>
                    {seg.item.timestamp && (
                      <span className={`${styles.feedTimestamp} ${seg.item.role === 'user' ? styles.feedTimestampUser : ''}`}>
                        <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor" style={{ marginRight: 3, verticalAlign: -1 }}>
                          <path d="M8 0a8 8 0 110 16A8 8 0 018 0zm0 1.5a6.5 6.5 0 100 13 6.5 6.5 0 000-13zM8 3a.75.75 0 01.75.75v3.69l2.28 2.28a.75.75 0 01-1.06 1.06l-2.5-2.5A.75.75 0 017.25 8V3.75A.75.75 0 018 3z"/>
                        </svg>
                        <FeedTime iso={seg.item.timestamp} />
                      </span>
                    )}
                  </>
                ) : (
                  <span className={styles.transcriptContent}>{seg.item.content}</span>
                )}
              </div>
              )}
            </div>
          );
        }
        // Single-tool group — show inline, no toggle
        if (seg.items.length === 1) {
          const tool = seg.items[0];
          const toolKey = itemKeys.get(tool)!;
          const diffKey = `${toolKey}-diff`;
          const argsKey = `${toolKey}-args`;
          const resultKey = `${toolKey}-result`;
          const isLastSegment = segIdx === segments.length - 1;
          // For Agent tool calls, resolve matching subagent by description
          let agentClickHandler: (() => void) | undefined;
          let matchedSubagentType: string | undefined;
          let matchedSubagent: Subagent | undefined;
          if (tool.toolName === 'Agent' && subagents && tool.inputJson) {
            try {
              const parsed = JSON.parse(tool.inputJson) as { description?: string };
              const desc = parsed.description;
              if (desc) {
                const match = subagents.find(s => s.description === desc);
                if (match) {
                  matchedSubagent = match;
                  matchedSubagentType = match.agentType;
                  if (onSelectSubagent) agentClickHandler = () => onSelectSubagent(match.agentId);
                }
              }
            } catch { /* ignore parse errors */ }
          }
          const isInlineExpanded = expandedInlineAgents.has(toolKey);
          const toggleInline = matchedSubagent ? () => setExpandedInlineAgents(prev => {
            const next = new Set(prev);
            if (next.has(toolKey)) next.delete(toolKey); else next.add(toolKey);
            return next;
          }) : undefined;
          return (
            <div key={segKey} data-ts={tool.timestamp} style={{ display: 'contents' }} onClickCapture={keepToolOpen(segKey)}>
              <ToolEntry
                tool={tool}
                diffKey={diffKey}
                argsKey={argsKey}
                resultKey={resultKey}
                expandedDiffs={expandedDiffs}
                setExpandedDiffs={setExpandedDiffs}
                expandedArgs={expandedArgs}
                setExpandedArgs={setExpandedArgs}
                expandedResults={expandedResults}
                setExpandedResults={setExpandedResults}
                ideName={ideName}
                showRunning={isLastSegment}
                showDuration={true}
                sessionState={sessionState}
                styles={styles}
                cwd={cwd}
                onAgentClick={agentClickHandler}
                subagentType={matchedSubagentType}
                isInlineExpanded={matchedSubagent ? isInlineExpanded : undefined}
                onToggleInline={toggleInline}
              />
              <ViewChips tools={seg.items} />
              {matchedSubagent && isInlineExpanded && (
                <div className={styles.inlineAgentFeed}>
                  {matchedSubagent.activityFeed?.length ? (
                    <FeedSegments
                      feed={matchedSubagent.activityFeed}
                      roleLabel={roleLabel}
                      styles={styles}
                      sessionState={matchedSubagent.state}
                    />
                  ) : (
                    <span className={styles.inlineAgentEmpty}>No activity yet</span>
                  )}
                </div>
              )}
            </div>
          );
        }
        // Multi-tool group — collapsible. The trailing group defaults open
        // (unless the user collapsed it) and folds once Claude replies with
        // text unless the user interacted with it; others open only if in the set.
        const isLastSegment = segIdx === segments.length - 1;
        const isActiveGroup = isLastSegment;
        const isExpanded = expandedToolGroups.has(segKey) ||
          (isActiveGroup && !collapsedToolGroups.has(segKey));
        const toolNames = seg.items.map(t => t.toolName ?? '').filter(Boolean);
        const summary = toolNames.length <= 3
          ? toolNames.join(', ')
          : toolNames.slice(0, 3).join(', ') + ` +${toolNames.length - 3}`;
        // Show the last tool's description as a hint (active tool or last completed)
        const lastTool = seg.items[seg.items.length - 1];
        const activeDesc = lastTool?.content || undefined;
        const groupTotalMs = seg.items.reduce((sum, t) => sum + (t.durationMs ?? 0), 0);
        const hasGroupDuration = seg.items.some(t => t.durationMs !== undefined);
        return (
          <div
            key={segKey}
            className={styles.toolGroup}
            data-ts={seg.items[0]?.timestamp}
            data-ts-list={seg.items.map(t => t.timestamp).filter(Boolean).join(' ')}
          >
            <button
              className={styles.toolGroupHeader}
              onClick={() => {
                setExpandedToolGroups(prev => {
                  const next = new Set(prev);
                  if (isExpanded) next.delete(segKey); else next.add(segKey);
                  return next;
                });
                setCollapsedToolGroups(prev => {
                  const next = new Set(prev);
                  if (isExpanded) next.add(segKey); else next.delete(segKey);
                  return next;
                });
              }}
            >
              <span className={styles.toolGroupIcon}>⚡</span>
              <span className={styles.toolGroupSummary}>{summary}</span>
              {isLastSegment && sessionState === 'working' && lastTool?.durationMs === undefined && (
                <span className={styles.toolRunningSpinner} />
              )}
              <span className={`${styles.toolDesc} ${isLastSegment ? '' : styles.toolDescHoverOnly}`} style={{ marginLeft: 4 }}>
                {lastTool?.toolName}{activeDesc ? `: ${(trimPath(activeDesc, cwd)).length > 50 ? trimPath(activeDesc, cwd).slice(0, 50) + '…' : trimPath(activeDesc, cwd)}` : ''}
              </span>
              {hasGroupDuration && (
                <span className={`${styles.toolDuration} ${styles.toolDescHoverOnly}`} title="Total duration">
                  <svg width="9" height="9" viewBox="0 0 16 16" fill="currentColor" style={{ marginRight: 2, verticalAlign: -0.5 }}>
                    <path d="M6.5.5a.5.5 0 00 0 1h3a.5.5 0 000-1zM8 3a6 6 0 100 12A6 6 0 008 3zm0 1.5a4.5 4.5 0 110 9 4.5 4.5 0 010-9zM8.25 5a.75.75 0 00-1.5 0v3.5c0 .414.336.75.75.75H10a.75.75 0 000-1.5H8.25z"/>
                  </svg>
                  took {groupTotalMs < 100 ? '<0.1' : (groupTotalMs / 1000).toFixed(1)}<span style={{ opacity: 0.6 }}>s</span>
                </span>
              )}
              <span className={styles.toolGroupCount}>{seg.items.length}</span>
              <span className={styles.toolGroupChevron}>{isExpanded ? '▾' : '▸'}</span>
            </button>
            {isExpanded && seg.items.map(tool => {
              const toolKey = itemKeys.get(tool)!;
              const diffKey = `${toolKey}-diff`;
              const argsKey = `${toolKey}-args`;
              const resultKey = `${toolKey}-result`;
              // Resolve agent-specific props for Agent tool entries inside multi-tool groups
              let agentClickHandler: (() => void) | undefined;
              let matchedSubagentType: string | undefined;
              let matchedSubagent: Subagent | undefined;
              if (tool.toolName === 'Agent' && subagents && tool.inputJson) {
                try {
                  const parsed = JSON.parse(tool.inputJson) as { description?: string };
                  const desc = parsed.description;
                  if (desc) {
                    const match = subagents.find(s => s.description === desc);
                    if (match) {
                      matchedSubagent = match;
                      matchedSubagentType = match.agentType;
                      if (onSelectSubagent) agentClickHandler = () => onSelectSubagent(match.agentId);
                    }
                  }
                } catch { /* ignore */ }
              }
              const inlineKey = toolKey;
              const isInlineExpanded = expandedInlineAgents.has(inlineKey);
              const toggleInline = matchedSubagent ? () => setExpandedInlineAgents(prev => {
                const next = new Set(prev);
                if (next.has(inlineKey)) next.delete(inlineKey); else next.add(inlineKey);
                return next;
              }) : undefined;
              return (
                <div key={toolKey} data-ts={tool.timestamp} style={{ display: 'contents' }} onClickCapture={keepToolOpen(segKey)}>
                  <ToolEntry
                    tool={tool}
                    diffKey={diffKey}
                    argsKey={argsKey}
                    resultKey={resultKey}
                    expandedDiffs={expandedDiffs}
                    setExpandedDiffs={setExpandedDiffs}
                    expandedArgs={expandedArgs}
                    setExpandedArgs={setExpandedArgs}
                    expandedResults={expandedResults}
                    setExpandedResults={setExpandedResults}
                    ideName={ideName}
                    showRunning={true}
                    showDuration={true}
                    sessionState={sessionState}
                    styles={styles}
                    cwd={cwd}
                    onAgentClick={agentClickHandler}
                    subagentType={matchedSubagentType}
                    isInlineExpanded={matchedSubagent ? isInlineExpanded : undefined}
                    onToggleInline={toggleInline}
                  />
                  {matchedSubagent && isInlineExpanded && (
                    <div className={styles.inlineAgentFeed}>
                      {matchedSubagent.activityFeed?.length ? (
                        <FeedSegments
                          feed={matchedSubagent.activityFeed}
                          roleLabel={roleLabel}
                          styles={styles}
                          sessionState={matchedSubagent.state}
                        />
                      ) : (
                        <span className={styles.inlineAgentEmpty}>No activity yet</span>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {/* Outside the fold: a pushed view stays one click away. */}
            <ViewChips tools={seg.items} />
          </div>
        );
      })}
    </>
  );
}
