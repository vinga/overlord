import React, { useState } from 'react';
import type { Session, Subagent } from '../../types';
import { WorkerAvatar } from '../WorkerAvatar';
import { STATE_COLORS, StateBadge, formatRelativeTime } from './statusParts';
import styles from '../DetailPanel.module.css';

/** The session's subagents: working ones, then the last hour's finished ones;
 *  older finished ones fold under "N older". */
export function SubagentsTab({ session: selectedSession, selectedSubagentId, onSelectSession }: {
  session: Session;
  selectedSubagentId?: string;
  onSelectSession?: (session: Session, subagentId?: string) => void;
}) {
  const [showIdleSubagents, setShowIdleSubagents] = useState(false);
  return (
    <div className={styles.scrollArea}>
      <section className={styles.section}>
        {(() => {
          const activeSubagents = selectedSession.subagents.filter(s => s.state === 'working' || s.state === 'thinking');
          const idleSubagents = selectedSession.subagents.filter(s => s.state === 'closed' || s.state === 'waiting');
          const RECENT_MS = 60 * 60 * 1000;
          const now = Date.now();
          const recentIdle = idleSubagents.filter(s => {
            const t = Date.parse(s.lastActivity);
            return Number.isFinite(t) && now - t <= RECENT_MS;
          });
          const olderIdle = idleSubagents.filter(s => !recentIdle.includes(s));
          const renderIdleItem = (sub: Subagent) => (
            <li
              key={sub.agentId}
              className={`${styles.subagentItem} ${sub.agentId === selectedSubagentId ? styles.subagentItemSelected : ''}`}
              style={{ cursor: 'pointer' }}
              onClick={() => onSelectSession?.(selectedSession, sub.agentId)}
            >
              <span className={styles.subagentTreeNub} />
              <WorkerAvatar sessionId={sub.agentId} color={selectedSession.color} size={28} />
              <span className={styles.subagentDot} style={{ background: STATE_COLORS[sub.state] }} />
              <div className={styles.subagentInfo}>
                <span className={styles.subagentType}>{sub.agentType}</span>
                <span className={styles.subagentDesc}>{sub.description}</span>
              </div>
              <span className={styles.summaryMeta}>{formatRelativeTime(sub.lastActivity)}</span>
              <StateBadge state={sub.state} />
              <span className={styles.subagentDoneLabel}>done</span>
            </li>
          );
          return (
            <>
              <ul className={styles.subagentList}>
                {activeSubagents.map((sub) => (
                  <li
                    key={sub.agentId}
                    className={`${styles.subagentItem} ${sub.agentId === selectedSubagentId ? styles.subagentItemSelected : ''}`}
                    style={{ cursor: 'pointer' }}
                    onClick={() => onSelectSession?.(selectedSession, sub.agentId)}
                  >
                    <span className={styles.subagentTreeNub} />
                    <WorkerAvatar sessionId={sub.agentId} color={selectedSession.color} size={28} />
                    <span className={styles.subagentDot} style={{ background: STATE_COLORS[sub.state] }} />
                    <div className={styles.subagentInfo}>
                      <span className={styles.subagentType}>{sub.agentType}</span>
                      <span className={styles.subagentDesc}>{sub.description}</span>
                    </div>
                    <StateBadge state={sub.state} />
                  </li>
                ))}
                {recentIdle.map(renderIdleItem)}
              </ul>
              {olderIdle.length > 0 && (
                <>
                  <button className={styles.collapseBtn} onClick={() => setShowIdleSubagents(!showIdleSubagents)}>
                    {showIdleSubagents ? '▾' : '▸'} {olderIdle.length} older
                  </button>
                  {showIdleSubagents && (
                    <ul className={styles.subagentList}>
                      {olderIdle.map(renderIdleItem)}
                    </ul>
                  )}
                </>
              )}
            </>
          );
        })()}
      </section>
    </div>
  );
}
