import React, { useEffect, useState } from 'react';
import type { RoomAnswerHead, SessionView } from '../../types';
import { answerPinId, pinAnswer, removeRoomAnswer } from '../../lib/answerPin';
import { showOrRestoreView } from '../../lib/viewChips';
import { removeView } from '../views/viewModel';
import styles from '../DetailPanel.module.css';

/** Pins an answer as a card in the right column's Views, for the whole room;
 *  again = unpin, wherever the card is now. */
export function PinAnswerButton({ overlordId, timestamp, markdown, views, roomAnswers, roomCwd }: {
  overlordId: string; timestamp: string; markdown: string; views?: readonly SessionView[];
  roomAnswers?: readonly RoomAnswerHead[]; roomCwd?: string;
}) {
  const id = answerPinId(timestamp);
  const inSession = !!views?.some(v => v.surfaceId === id);
  const inRoom = !!roomAnswers?.some(a => a.surfaceId === id);
  const saved = inSession || inRoom;
  // Shown at once; the next snapshot confirms it.
  const [wanted, setWanted] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setWanted(null); }, [saved]);
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(null), 4000);
    return () => clearTimeout(t);
  }, [error]);
  const pinned = wanted ?? saved;

  const toggle = async () => {
    setError(null);
    setWanted(!pinned);
    if (pinned) {
      if (inSession) removeView(overlordId, id);
      if (inRoom && roomCwd && !await removeRoomAnswer(id, roomCwd)) { setWanted(null); setError('Not unpinned — try again'); }
      return;
    }
    const failed = await pinAnswer(overlordId, timestamp, markdown);
    if (failed) { setWanted(null); setError(failed); return; }
    // Opens the new card and scrolls to it once the snapshot brings it.
    for (let i = 0; i < 20 && !document.querySelector(`[data-view-card="${id}"]`); i++) {
      await new Promise(r => setTimeout(r, 150));
    }
    void showOrRestoreView(id, { overlordId, views: [{ surfaceId: id }] });
  };

  return (
    <>
      <button
        type="button"
        className={`${styles.rawToggle} ${styles.pinBubbleBtn}`}
        data-on={pinned || undefined}
        onClick={() => void toggle()}
        title={pinned ? 'Unpin from the right column' : 'Pin this answer to the room (right column)'}
        aria-label={pinned ? 'Unpin answer' : 'Pin answer'}
        aria-pressed={pinned}
      >
        <svg width="10" height="10" viewBox="0 0 16 16" aria-hidden="true" fill={pinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5.5 1.5h5M6.3 1.5v5L4 9.5h8L9.7 6.5v-5M8 9.5v5" />
        </svg>
      </button>
      {error && <span className={styles.pinError} role="alert">{error}</span>}
    </>
  );
}
