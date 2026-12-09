import React, { useEffect, useState } from 'react';
import type { Room } from '../types';
import { setAgentSpeechMuted } from '../components/AgentVoiceToggle';
import styles from './mobile.module.css';

export function AppMenuButton({ onOpen, expanded = false }: { onOpen?: () => void; expanded?: boolean }) {
  if (!onOpen) return null;
  return <button className={styles.appMenuButton} onClick={onOpen} aria-label="Application menu" aria-expanded={expanded}>
    <img className={styles.brandIcon} src="/favicon.svg" alt="" width="28" height="28" />
  </button>;
}

/** Application/device preferences belong here, independently of the open chat. */
export function AppMenu({ onClose, onUpdates, autoUpdates, updateSeconds, rooms, activeRoom, onNewSession }: {
  onClose: () => void;
  onUpdates: () => void;
  autoUpdates: boolean;
  updateSeconds: number;
  rooms: readonly Room[];
  activeRoom?: Room;
  onNewSession: (room: Room) => void;
}) {
  const [choosingRoom, setChoosingRoom] = useState(false);
  const [muted, setMuted] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let alive = true;
    setError(false);
    void fetch('/api/speech/agent-muted').then(async response => {
      if (!response.ok) throw new Error('Voice setting unavailable');
      const data = await response.json() as { muted: boolean };
      if (typeof data.muted !== 'boolean') throw new Error('Invalid voice setting');
      if (alive) setMuted(data.muted);
    }).catch(() => { if (alive) setError(true); });
    return () => { alive = false; };
  }, [retry]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [onClose]);
  const toggleVoice = async () => {
    if (muted === null || saving) return;
    // Flip at once; put it back if the server refuses.
    const next = !muted;
    setMuted(next); setSaving(true); setError(false);
    try {
      const response = await setAgentSpeechMuted(next);
      if (!response.ok) throw new Error('Could not change voice setting');
    } catch { setMuted(!next); setError(true); }
    finally { setSaving(false); }
  };
  if (choosingRoom) return <div className={styles.sheetBackdrop} onClick={onClose}>
    <div className={`${styles.sheet} ${styles.actionSheet}`} role="menu" aria-label="New session room" onClick={event => event.stopPropagation()}>
      <div className={styles.actionHeader}>
        <button className={styles.actionDismiss} onClick={() => setChoosingRoom(false)} aria-label="Back to application menu">‹</button>
        <span className={styles.actionTitle}>New session · Choose room</span>
        <button className={styles.actionDismiss} onClick={onClose} aria-label="Close application menu">×</button>
      </div>
      {rooms.map(room => <button key={room.id} className={styles.actionRow} role="menuitem"
        aria-label={`New session in ${room.name}`} onClick={() => { onNewSession(room); onClose(); }}>
        <span className={styles.actionIcon} aria-hidden="true">＋</span> {room.name}
      </button>)}
    </div>
  </div>;
  return <div className={styles.sheetBackdrop} onClick={onClose}>
    <div className={`${styles.sheet} ${styles.actionSheet}`} role="menu" aria-label="Application settings" onClick={event => event.stopPropagation()}>
      <div className={styles.actionHeader}>
        <span className={styles.actionTitle}>Overlord · Application</span>
        <button className={styles.actionDismiss} onClick={onClose} aria-label="Close application menu">×</button>
      </div>
      <button className={styles.actionRow} role="menuitem" disabled={!activeRoom && rooms.length === 0}
        onClick={() => { if (activeRoom) { onNewSession(activeRoom); onClose(); } else setChoosingRoom(true); }}>
        <span className={styles.actionIcon} aria-hidden="true">＋</span>
        <span className={styles.actionLabel}>New session<span className={styles.actionHint}>{activeRoom ? `Room: ${activeRoom.name}` : 'Choose room…'}</span></span>
      </button>
      <div className={styles.actionDivider} role="separator" />
      <button className={styles.actionRow} role="menuitem" onClick={() => { onClose(); onUpdates(); }}>
        <span className={styles.actionIcon} aria-hidden="true">↻</span>
        <span className={styles.actionLabel}>Update frequency<span className={styles.actionHint}>Mobile data · this device</span></span>
        <span className={styles.actionMeta}>{autoUpdates ? 'Auto' : `${updateSeconds}s`}</span>
      </button>
      <button className={styles.actionRow} role="menuitemcheckbox" aria-checked={muted === true}
        disabled={muted === null || saving} onClick={() => void toggleVoice()}>
        <span className={styles.actionIcon} aria-hidden="true">{muted ? '🔇' : '🔊'}</span>
        <span className={styles.actionLabel}>Mute agents’ voice<span className={styles.actionHint}>All sessions</span></span>
        <span className={styles.actionMeta}>{saving ? 'Saving…' : muted === null ? 'Loading…' : muted ? 'Muted' : 'On'}</span>
      </button>
      {error && <div className={styles.appMenuError} role="alert">Could not load or save the voice setting. <button onClick={() => setRetry(n => n + 1)}>Retry</button></div>}
      <div className={styles.actionDivider} role="separator" />
      <a className={styles.actionRow} role="menuitem" href="/?desktop=1">
        <span className={styles.actionIcon} aria-hidden="true">↗</span> Desktop view
      </a>
    </div>
  </div>;
}
