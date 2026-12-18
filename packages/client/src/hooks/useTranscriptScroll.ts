import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/** A prepend anchor older than this belongs to a fetch that brought nothing. */
const PREPEND_ANCHOR_MS = 15000;

/** Room kept above a long answer's first line — the sticky question header covers the top. */
const ANSWER_TOP_ROOM = 52;
/** An answer counts as the newest item when this little follows it (status rows, padding). */
const ANSWER_TAIL_MAX = 96;

/**
 * Where to scroll so the newest agent answer is read from its first line: its
 * top when it is the last thing in the feed and taller than the view, else null
 * (follow the bottom). `data-ts` names the answer so it is placed only once.
 */
function longLatestAnswer(el: HTMLElement): { ts: string; top: number } | null {
  const answers = el.querySelectorAll<HTMLElement>('[class*="role_assistant"][data-ts]');
  const last = answers[answers.length - 1];
  if (!last) return null;
  const outer = el.getBoundingClientRect();
  const r = last.getBoundingClientRect();
  const top = r.top - outer.top + el.scrollTop;
  if (el.scrollHeight - (top + r.height) > ANSWER_TAIL_MAX) return null;
  if (r.height <= el.clientHeight - ANSWER_TOP_ROOM) return null;
  return { ts: last.dataset.ts ?? '', top: Math.max(0, top - ANSWER_TOP_ROOM) };
}

/** How long a tab switch keeps re-applying the restored scroll position. */
const RESTORE_WINDOW_MS = 1000;

type JumpLabel = { label: string; depth: number } | null;
type JumpAction = { label: string; depth: number; run: () => void };

interface UseTranscriptScrollArgs {
  // Re-runs auto-scroll on feed change
  feed: unknown;
  // Extra (lazily-fetched) feed prepended for closed sessions; included so
  // auto-scroll fires when the async history arrives after session switch.
  extraFeed?: unknown;
  subagentFeed: unknown;
  // Which conversation is shown (session + subagent). Opening one shows a long
  // last answer from its first line again, even if it was placed before.
  feedKey?: string;
  activeTab: string;
  // Triggers force-scroll-to-bottom (user sent a message)
  sendCount: number;
  // Whether a search/scroll target is active — when user scrolls to bottom, callback fires
  hasScrollTarget: boolean;
  onReachedBottomWithTarget?: () => void;
}

export function useTranscriptScroll({
  feed,
  extraFeed,
  subagentFeed,
  feedKey,
  activeTab,
  sendCount,
  hasScrollTarget,
  onReachedBottomWithTarget,
}: UseTranscriptScrollArgs) {
  const transcriptRef = useRef<HTMLDivElement>(null);
  const isAtBottomRef = useRef(true);
  // When the user initiates an up-jump, lock out auto-scroll-to-bottom for a short
  // window. The smooth-scroll animation starts from scrollTop ≈ bottom, so the first
  // few scroll frames would otherwise re-mark us as "at bottom" and let the feed
  // autoscroll effect hijack the scroll back to MAX_SAFE_INTEGER.
  const autoScrollLockUntilRef = useRef(0);
  // Last scroll offset the user had — the transcript unmounts while another tab
  // (Notes, Details…) is open, and a remount starts at the top.
  const lastScrollTopRef = useRef(0);
  const [scrollJumpLabels, setScrollJumpLabels] = useState<{ up: JumpLabel; down: JumpLabel }>({ up: null, down: null });

  const onReachedBottomRef = useRef(onReachedBottomWithTarget);
  onReachedBottomRef.current = onReachedBottomWithTarget;
  const hasScrollTargetRef = useRef(hasScrollTarget);
  hasScrollTargetRef.current = hasScrollTarget;

  function countScopeDepth(targetEl: HTMLElement | null, outer: HTMLElement): number {
    if (!targetEl || targetEl === outer) return 0;
    let depth = 0;
    let cur: HTMLElement | null = targetEl;
    while (cur && cur !== outer) {
      const cls = cur.className;
      if (typeof cls === 'string' && (cls.includes('inlineAgentFeed') || cls.includes('transcriptBubble'))) {
        depth++;
      }
      cur = cur.parentElement;
    }
    return depth;
  }

  function findLongBubbleAtCenter(outer: HTMLElement): HTMLElement | null {
    const outerRect = outer.getBoundingClientRect();
    const targetY = outerRect.top + outerRect.height / 2;
    const minHeight = outer.clientHeight * 1.5;
    const bubbles = outer.querySelectorAll<HTMLElement>('[class*="transcriptBubble"]');
    let best: HTMLElement | null = null;
    for (const b of bubbles) {
      const r = b.getBoundingClientRect();
      if (r.height < minHeight) continue;
      if (r.top <= targetY && r.bottom >= targetY) {
        if (!best || best.contains(b)) best = b;
      }
    }
    return best;
  }

  function findAgentBlockAtCenter(outer: HTMLElement): HTMLElement | null {
    const blocks = outer.querySelectorAll<HTMLElement>('[class*="inlineAgentFeed"]');
    const outerRect = outer.getBoundingClientRect();
    const targetY = outerRect.top + outerRect.height / 2;
    for (const b of blocks) {
      const r = b.getBoundingClientRect();
      if (r.top <= targetY && r.bottom >= targetY) return b;
    }
    return null;
  }

  function scrollElement(el: HTMLElement, top: number) {
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion) el.scrollTop = top;
    else el.scrollTo({ top, behavior: 'smooth' });
  }

  function computeJumps(): { up: JumpAction | null; down: JumpAction | null } {
    const outer = transcriptRef.current;
    if (!outer) return { up: null, down: null };
    const outerScrollable = outer.scrollHeight - outer.clientHeight;
    if (outerScrollable < 16) return { up: null, down: null };

    const outerEl: HTMLElement = outer;
    const bubble = findLongBubbleAtCenter(outerEl);
    const agentBlock = findAgentBlockAtCenter(outerEl);
    const room = 200;
    const outerRect = outerEl.getBoundingClientRect();

    function topInOuter(el: HTMLElement) {
      return el.getBoundingClientRect().top - outerRect.top + outerEl.scrollTop;
    }
    function bottomInOuter(el: HTMLElement) {
      return el.getBoundingClientRect().bottom - outerRect.top + outerEl.scrollTop;
    }

    let up: JumpAction | null = null;
    let down: JumpAction | null = null;

    const upExtra = 100;
    if (bubble) {
      const bTop = topInOuter(bubble);
      if (outer.scrollTop - bTop >= room) {
        up = { label: 'Bubble top', depth: countScopeDepth(bubble, outerEl), run: () => scrollElement(outer, Math.max(0, bTop - 8 - upExtra)) };
      }
    }
    if (!up && agentBlock) {
      const aTop = topInOuter(agentBlock);
      if (outer.scrollTop - aTop >= room) {
        up = { label: 'Agent start', depth: countScopeDepth(agentBlock, outerEl), run: () => scrollElement(outer, Math.max(0, aTop - 8 - upExtra)) };
      }
    }
    if (!up && outerEl.scrollTop >= 64) {
      up = { label: 'Session top', depth: 0, run: () => scrollElement(outerEl, 0) };
    }

    const viewBottom = outer.scrollTop + outer.clientHeight;
    if (bubble) {
      const bBot = bottomInOuter(bubble);
      if (bBot - viewBottom >= room) {
        down = { label: 'Bubble bottom', depth: countScopeDepth(bubble, outerEl), run: () => scrollElement(outer, bBot - outer.clientHeight + 8) };
      }
    }
    if (!down && agentBlock) {
      const aBot = bottomInOuter(agentBlock);
      if (aBot - viewBottom >= room) {
        down = { label: 'Agent end', depth: countScopeDepth(agentBlock, outerEl), run: () => scrollElement(outer, aBot - outer.clientHeight + 8) };
      }
    }
    if (!down && outer.scrollHeight - viewBottom >= Math.min(room, 64)) {
      down = { label: 'Session latest', depth: 0, run: () => scrollElement(outer, outer.scrollHeight) };
    }

    return { up, down };
  }

  const recomputeJump = useCallback(() => {
    const { up, down } = computeJumps();
    setScrollJumpLabels(prev => {
      const upNext = up ? { label: up.label, depth: up.depth } : null;
      const downNext = down ? { label: down.label, depth: down.depth } : null;
      if (prev.up?.label === upNext?.label && prev.up?.depth === upNext?.depth &&
          prev.down?.label === downNext?.label && prev.down?.depth === downNext?.depth) return prev;
      return { up: upNext, down: downNext };
    });
  }, []);

  const handleTranscriptScroll = useCallback(() => {
    const el = transcriptRef.current;
    if (!el) return;
    const threshold = 40;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
    lastScrollTopRef.current = el.scrollTop;
    if (!(atBottom && Date.now() < autoScrollLockUntilRef.current)) {
      isAtBottomRef.current = atBottom;
    }
    if (atBottom && hasScrollTargetRef.current) onReachedBottomRef.current?.();
    recomputeJump();
  }, [recomputeJump]);

  const handleScrollJumpUp = useCallback(() => {
    const { up } = computeJumps();
    if (!up) return;
    // Disengage auto-scroll-to-bottom and lock it out for the duration of the
    // smooth-scroll animation. Without the lock, the first scroll frames still
    // register as "at bottom" (< 40px moved) and feed updates mid-animation
    // would snap scrollTop back to MAX_SAFE_INTEGER.
    isAtBottomRef.current = false;
    autoScrollLockUntilRef.current = Date.now() + 1000;
    up.run();
  }, []);

  const handleScrollJumpDown = useCallback(() => {
    const { down } = computeJumps();
    if (!down) return;
    if (down.label === 'Session latest') isAtBottomRef.current = true;
    down.run();
  }, []);

  const scrollToBottom = useCallback(() => {
    const raf1 = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (transcriptRef.current) {
          transcriptRef.current.scrollTop = Number.MAX_SAFE_INTEGER;
        }
      });
    });
    return () => cancelAnimationFrame(raf1);
  }, []);

  /** A session was just opened: the bottom, or the first line of a long last answer. */
  const scrollToLatest = useCallback(() => {
    const el = transcriptRef.current;
    if (!el) return;
    const answer = longLatestAnswer(el);
    if (answer) {
      placedAnswerRef.current = answer.ts;
      el.scrollTop = answer.top;
    } else {
      el.scrollTop = Number.MAX_SAFE_INTEGER;
    }
  }, []);

  // Auto-scroll when feed changes, only if already at bottom. A new answer
  // taller than the view is shown from its first line instead — following the
  // bottom would hide its start. Each answer is placed once (`placedAnswerRef`),
  // so reading on to its end does not snap back up on the next feed tick.
  const placedAnswerRef = useRef('');
  const shownFeedKeyRef = useRef(feedKey);
  useEffect(() => {
    if (shownFeedKeyRef.current !== feedKey) {
      shownFeedKeyRef.current = feedKey;
      placedAnswerRef.current = '';
    }
    if (Date.now() < autoScrollLockUntilRef.current) return;
    if (!isAtBottomRef.current) return;
    const raf = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el = transcriptRef.current;
        if (!el) return;
        const answer = longLatestAnswer(el);
        if (answer && answer.ts !== placedAnswerRef.current) {
          placedAnswerRef.current = answer.ts;
          el.scrollTop = answer.top;
          return;
        }
        el.scrollTop = Number.MAX_SAFE_INTEGER;
      });
    });
    return () => cancelAnimationFrame(raf);
  }, [feed, extraFeed, subagentFeed, feedKey]);

  // Older history prepended ("· · ·"): keep the messages the user was looking
  // at in place. At scrollTop 0 the browser does no scroll anchoring, so the
  // view would otherwise land on the first of the loaded messages.
  const prependAnchorRef = useRef<{ height: number; top: number; at: number } | null>(null);
  const keepPositionOnPrepend = useCallback(() => {
    const el = transcriptRef.current;
    if (el) prependAnchorRef.current = { height: el.scrollHeight, top: el.scrollTop, at: Date.now() };
  }, []);
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    prependAnchorRef.current = null;
    const el = transcriptRef.current;
    if (!anchor || !el || Date.now() - anchor.at > PREPEND_ANCHOR_MS) return;
    const grown = el.scrollHeight - anchor.height;
    if (grown > 0) el.scrollTop = anchor.top + grown;
  }, [extraFeed]);

  // Back on a tab that shows the transcript: restore where the user was. At the
  // bottom → stay pinned there while late content (markdown, images, code) grows
  // the feed; scrolled up → return to that offset. Two frames after a single
  // scroll-to-bottom were not enough, so the view landed above the end.
  useEffect(() => {
    const el = transcriptRef.current;
    if (!el) return;
    const wasAtBottom = isAtBottomRef.current;
    const target = lastScrollTopRef.current;
    let userMoved = false;
    // A long last answer not yet shown from its top (page load) goes there,
    // and stays there while late content resizes the feed.
    let placingTs: string | null = null;
    const apply = () => {
      if (userMoved) return;
      if (!wasAtBottom) { el.scrollTop = target; return; }
      const answer = longLatestAnswer(el);
      if (answer && (answer.ts !== placedAnswerRef.current || answer.ts === placingTs)) {
        placingTs = answer.ts;
        placedAnswerRef.current = answer.ts;
        el.scrollTop = answer.top;
      } else {
        el.scrollTop = Number.MAX_SAFE_INTEGER;
      }
    };
    apply();
    // The container holds several blocks (watch list, feed…) — watch each.
    const ro = new ResizeObserver(apply);
    for (const child of Array.from(el.children)) ro.observe(child);
    // Any user scroll input ends the restore.
    const stop = () => { userMoved = true; };
    el.addEventListener('wheel', stop, { passive: true });
    el.addEventListener('touchstart', stop, { passive: true });
    el.addEventListener('keydown', stop);
    const done = setTimeout(() => ro.disconnect(), RESTORE_WINDOW_MS);
    return () => {
      clearTimeout(done);
      ro.disconnect();
      el.removeEventListener('wheel', stop);
      el.removeEventListener('touchstart', stop);
      el.removeEventListener('keydown', stop);
    };
  }, [activeTab]);

  // Force scroll to bottom when user sends a message
  useEffect(() => {
    if (sendCount === 0) return;
    isAtBottomRef.current = true;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (transcriptRef.current) {
          transcriptRef.current.scrollTop = Number.MAX_SAFE_INTEGER;
        }
      });
    });
  }, [sendCount]);

  return {
    transcriptRef,
    isAtBottomRef,
    scrollJumpLabels,
    handleTranscriptScroll,
    handleScrollJumpUp,
    handleScrollJumpDown,
    recomputeJump,
    scrollToBottom,
    scrollToLatest,
    keepPositionOnPrepend,
  };
}
