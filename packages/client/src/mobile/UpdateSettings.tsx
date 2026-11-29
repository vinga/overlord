import React, { useEffect, useState } from 'react';
import styles from './mobile.module.css';
import { mobileUpdateInterval, saveNetworkMode, type NetworkMode, type MobileNetwork } from './useMobileNetwork';

const STORAGE_KEY = 'overlord:mobileUpdateSeconds';
export function readUpdateSeconds(): number {
  try {
    const n = Number(localStorage.getItem(STORAGE_KEY));
    return Number.isInteger(n) && n >= 2 && n <= 300 ? n : 2;
  } catch { return 2; }
}
export function saveUpdateSeconds(seconds: number): void {
  try { localStorage.setItem(STORAGE_KEY, String(seconds)); } catch { /* private mode */ }
}

export function readAutoUpdates(): boolean {
  try { return localStorage.getItem('overlord:mobileAutoUpdates') !== 'false'; } catch { return true; }
}

/** A device preference: it affects only this phone's background updates. */
export function UpdateSettings({ seconds, autoUpdates, networkMode = 'auto', network = { type: 'unknown', saveData: false }, onSave, onClose }: {
  seconds: number;
  autoUpdates: boolean;
  networkMode?: NetworkMode;
  network?: MobileNetwork;
  onSave: (seconds: number, autoUpdates: boolean, networkMode: NetworkMode) => void;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<NetworkMode>(networkMode);
  const [automatic, setAutomatic] = useState(autoUpdates);
  const [draft, setDraft] = useState(String(seconds));
  const n = Number(draft);
  const valid = Number.isInteger(n) && n >= 2 && n <= 300;
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [onClose]);
  return (
    <div className={styles.sheetBackdrop} onClick={onClose}>
      <form className={`${styles.sheet} ${styles.updateSheet}`} role="dialog" aria-modal="true" aria-label="Update frequency"
        onClick={e => e.stopPropagation()} onSubmit={e => {
          e.preventDefault();
          if (valid) {
            saveUpdateSeconds(n);
            try { localStorage.setItem('overlord:mobileAutoUpdates', String(automatic)); } catch { /* private mode */ }
            saveNetworkMode(mode);
            onSave(n, automatic, mode); onClose();
          }
        }}>
        <div className={styles.sheetTitle}>Update frequency</div>
        <label className={styles.autoUpdateLabel}>
          <input type="checkbox" checked={automatic} onChange={e => setAutomatic(e.target.checked)} />
          Auto — adapt to activity and connection
        </label>
        {automatic && <>
          <label className={styles.updateLabel}>
            Connection
            <select className={styles.networkSelect} value={mode} onChange={e => setMode(e.target.value as NetworkMode)}>
              <option value="auto">Detect automatically</option>
              <option value="wifi">Wi-Fi</option>
              <option value="mobile">Mobile data</option>
            </select>
          </label>
          <p className={styles.sheetSubtitle}>
            {mode === 'auto' && (network.type === 'unknown'
              ? 'Connection type unavailable — using the mobile-data interval. '
              : `Detected: ${network.type === 'wifi' ? 'Wi-Fi' : 'mobile data'}. `)}
            {mode === 'auto' && network.saveData && 'Data saver is on. '}
            Active updates: every {mobileUpdateInterval(valid ? n : seconds, true, mode, network) / 1000}s.
          </p>
        </>}
        <label className={styles.updateLabel}>
          {automatic ? 'Active interval on Wi-Fi (seconds)' : 'Background updates every (seconds)'}
          <input className={styles.search} type="number" inputMode="numeric" min="2" max="300" step="1"
            value={draft} onChange={e => setDraft(e.target.value)} />
        </label>
        <p className={styles.sheetSubtitle}>{automatic ? 'Mobile data: at least 10s. Idle: at least 30s. Activity changes arrive immediately.' : 'Longer intervals use less mobile data, but new replies and status changes appear later.'} 2–300 seconds. Saved on this device.</p>
        <div className={styles.updateFooter}>
          <button className={styles.actionRow} type="button" onClick={onClose}>Cancel</button>
          <button className={styles.primaryBtn} type="submit" disabled={!valid}>Save</button>
        </div>
      </form>
    </div>
  );
}
