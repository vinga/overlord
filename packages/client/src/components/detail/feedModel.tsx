import React from 'react';
import type { Session, ActivityItem } from '../../types';
import styles from '../DetailPanel.module.css';
import { startSideTask } from '../../lib/sideTask';

export type FeedSegment =
  | { type: 'message'; item: ActivityItem }
  | { type: 'toolGroup'; items: ActivityItem[] }
  | { type: 'thinking'; item: ActivityItem }
  | { type: 'question'; item: ActivityItem }
  | { type: 'compact'; item: ActivityItem }
  | { type: 'recap'; item: ActivityItem }
  | { type: 'speech'; item: ActivityItem }
  | { type: 'summary'; item: ActivityItem }
  | { type: 'progress'; toolUseId: string; timestamp?: string };

/** "Generating title…" above the composer; on failure, a retry. */
export function SideTaskLine({ sessionId, task }: { sessionId: string; task: NonNullable<Session['sideTask']> }) {
  const what = task.kind === 'title' ? 'title' : 'summary';
  if (task.state === 'running') {
    return (
      <div className={styles.sideTaskLine} role="status">
        <span className={styles.sideTaskDot} aria-hidden />
        {task.kind === 'title' ? 'Generating title aside…' : 'Summarizing aside…'}
      </div>
    );
  }
  return (
    <div className={`${styles.sideTaskLine} ${styles.sideTaskFailed}`} role="status" title={task.error}>
      {`${what[0].toUpperCase()}${what.slice(1)} failed`}
      <button type="button" className={styles.sideTaskRetry} onClick={() => startSideTask(sessionId, task.kind)}>Retry</button>
    </div>
  );
}

export function buildSegments(feed: ActivityItem[]): FeedSegment[] {
  const segments: FeedSegment[] = [];
  for (const item of feed) {
    if (item.kind === 'compact') {
      segments.push({ type: 'compact', item });
    } else if (item.kind === 'recap') {
      segments.push({ type: 'recap', item });
    } else if (item.kind === 'speech') {
      segments.push({ type: 'speech', item });
    } else if (item.kind === 'summary') {
      segments.push({ type: 'summary', item });
    } else if (item.kind === 'tool' && item.toolName === 'AskUserQuestion') {
      // AskUserQuestion is rendered as its own prominent Q&A block, never grouped
      segments.push({ type: 'question', item });
    } else if (item.kind === 'tool') {
      const last = segments[segments.length - 1];
      if (last?.type === 'toolGroup' && item.toolName !== 'Agent') {
        last.items.push(item);
      } else {
        segments.push({ type: 'toolGroup', items: [item] });
      }
      // A background Bash closes its group: its progress card sits right under it.
      if (item.toolUseId) segments.push({ type: 'progress', toolUseId: item.toolUseId, timestamp: item.timestamp });
    } else if (item.kind === 'thinking') {
      segments.push({ type: 'thinking', item });
    } else {
      segments.push({ type: 'message', item });
    }
  }
  return segments;
}
