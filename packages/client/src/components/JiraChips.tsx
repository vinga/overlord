import React, { useState } from 'react';
import styles from './JiraChips.module.css';
import { useJiraMeta } from '../hooks/useJiraMeta';
import { JiraTypeIcon } from './JiraTypeIcon';
import { JiraPeek } from './JiraHoverCard';
import { CopyUrl } from './CopyUrl';
import { PinUrl } from './PinUrl';
import { ToRoomButton } from './PinBar';
import copyStyles from './CopyUrl.module.css';
import { SetTitleIcon } from './SetTitleIcon';
import { adoptJiraTicket } from '../lib/jiraAdopt';

interface Props {
  keys: string[];
  baseUrl?: string;
  sessionId?: string;
  /** Optimistic rename path (same one the label editor uses). When absent the
   *  adopt gesture PUTs the name directly. */
  onRename?: (name: string) => void;
  /** Full-width cards: key + status on the first line, title below. */
  card?: boolean;
  /** A JiraHoverCard covers these chips: no native title tooltip. */
  hoverCard?: boolean;
  /** overlordId: each chip gets a pin icon that pins the ticket to this session. */
  pinTo?: string;
  /** The session's room: each chip gets a house icon that pins the ticket there. */
  pinRoom?: string;
  /** Room / Session tag of a pinned key; it replaces the pin-to-room icon. */
  badge?: (key: string) => React.ReactNode;
}

const VISIBLE = 3;

export function JiraChips({ keys, baseUrl, sessionId, onRename, card = false, hoverCard = false, pinTo, pinRoom, badge }: Props) {
  const meta = useJiraMeta();
  const [expanded, setExpanded] = useState(false);
  const [dismissing, setDismissing] = useState<Set<string>>(() => new Set());
  const [adopted, setAdopted] = useState<string | null>(null);
  if (!keys || keys.length === 0) return null;

  const shown = keys.filter(k => !dismissing.has(k));
  if (shown.length === 0) return null;

  const visible = expanded ? shown : shown.slice(0, VISIBLE);
  const overflow = shown.length - VISIBLE;
  const trimmedBase = baseUrl?.replace(/\/+$/, '');

  const stop = (e: React.MouseEvent) => e.stopPropagation();

  const adopt = (key: string) => {
    if (!sessionId) return;
    adoptJiraTicket(sessionId, key, meta?.[key], onRename);

    setAdopted(key);
    setTimeout(() => setAdopted(prev => (prev === key ? null : prev)), 700);
  };

  const dismiss = (e: React.MouseEvent, key: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (!sessionId) return;
    setDismissing(prev => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    void fetch(`/api/sessions/${sessionId}/jira-keys/${encodeURIComponent(key)}`, {
      method: 'DELETE',
    }).catch(() => {
      setDismissing(prev => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    });
  };

  return (
    <div className={`${styles.row} ${card ? styles.card : ''}`} onClick={stop}>
      {visible.map((key) => {
        const isLink = !!trimmedBase;
        const m = meta?.[key];
        const title = m?.title;
        const href = trimmedBase ? `${trimmedBase}/browse/${encodeURIComponent(key)}` : undefined;
        // Status tooltip (e.g. "Bug · In Progress"); omitted when nothing resolved.
        const status = [m?.type, m?.status].filter(Boolean).join(' · ');
        const tip = hoverCard ? undefined : status || undefined;
        const chipClass = [
          styles.chip,
          sessionId ? styles.chipHasDismiss : '',
          adopted === key ? styles.adopted : '',
        ].filter(Boolean).join(' ');
        const level = badge?.(key);
        const content = (
          <>
            <JiraTypeIcon type={m?.type} />
            <span className={styles.chipKey}>{key}</span>
            {level}
            <CopyUrl url={href} />
            <PinUrl url={href} overlordId={pinTo} />
            {href && pinRoom !== undefined && !level && (
              <ToRoomButton className={copyStyles.copy}
                onPin={() => fetch('/api/pins', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ cwd: pinRoom, url: href, kind: 'ticket' }),
                }).then(r => r.ok, () => false)} />
            )}
            {hoverCard && <JiraPeek />}
            {sessionId && <SetTitleIcon ticketKey={key} onSet={() => adopt(key)} />}
            {title && <span className={styles.chipTitle}>{title}</span>}
            {m?.status && (
              <span className={styles.chipStatus} data-cat={m.statusCategory ?? 'unknown'}>
                {m.status}
              </span>
            )}
          </>
        );
        const dismissBtn = sessionId ? (
          <button
            type="button"
            className={styles.dismiss}
            onClick={(e) => dismiss(e, key)}
            aria-label={`Dismiss ${key}`}
          >
            ×
          </button>
        ) : null;
        return isLink ? (
          <span key={key} className={styles.chipWrap} data-jira-key={key}>
            <a
              className={chipClass}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              onClick={stop}
              title={tip}
            >
              {content}
              {dismissBtn}
            </a>
          </span>
        ) : (
          <span key={key} className={styles.chipWrap} data-jira-key={key}>
            <button
              type="button"
              className={`${chipClass} ${styles.chipUnconfigured}`}
              title={tip}
              onClick={(e) => {
                e.stopPropagation();
                alert('Set the JIRA Base URL in Settings (gear icon) to make these chips clickable.\n\nExample: https://exampleorg.atlassian.net');
              }}
            >
              {content}
              {dismissBtn}
            </button>
          </span>
        );
      })}
      {!expanded && overflow > 0 && (
        <button
          type="button"
          className={styles.more}
          onClick={(e) => { e.stopPropagation(); setExpanded(true); }}
        >
          +{overflow}
        </button>
      )}
      {expanded && shown.length > VISIBLE && (
        <button
          type="button"
          className={styles.more}
          onClick={(e) => { e.stopPropagation(); setExpanded(false); }}
        >
          show less
        </button>
      )}
    </div>
  );
}
