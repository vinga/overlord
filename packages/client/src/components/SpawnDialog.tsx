import React, { useState, useEffect, useRef, useCallback } from 'react';
import ReactDOM from 'react-dom';
import type { SessionProvider, TerminalSpawnMode } from '../types';
import { ROOM_PREFIX_ENABLED } from '../config/featureFlags';
import { parseAutoTitleWords, saveAutoTitle, saveSpawnDefault, useAutoTitle, useSpawnDefault } from './quickSpawn';
import { requestProviderInstall, useProviderAvailability, isProviderMissing, loadProviderAvailability } from '../lib/providerAvailability';
import styles from './SpawnDialog.module.css';

/** Session providers only. Notes and shells have separate creation actions. */
type UiProvider = 'claude' | 'opencode' | 'codex' | 'antigravity';

interface Props {
  open: boolean;
  kind?: 'session' | 'note' | 'raw';
  onClose: () => void;
  /** `name` arrives with the room prefix already applied; `prefix` is passed
   *  separately so the room caller can persist it to /api/room-config.
   *  `model`: Claude only; undefined = claude's own default. */
  onSpawn: (cwd: string, name: string, mode: TerminalSpawnMode, provider: SessionProvider, prefix: string, model?: string) => void;
  /** Set ⇒ room variant: directory row collapsed to this path (expandable). */
  fixedCwd?: string;
  defaultPath?: string;
  suggestedName?: string;
  /** Room variant only — shown as the prefix input, debounce-saved to /api/room-config. */
  initialPrefix?: string;
  onPrefixSaved?: (prefix: string) => void;
  bridgePath?: string;
  onCopyAndClose?: () => void;
}

function InfoTooltip({ text }: { text: string }) {
  const [visible, setVisible] = useState(false);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  return (
    <span
      onMouseEnter={e => {
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        setPos({ x: r.left + r.width / 2, y: r.top - 8 });
        setVisible(true);
      }}
      onMouseLeave={() => setVisible(false)}
      style={{ display: 'inline-flex', alignItems: 'center', cursor: 'default', color: 'rgba(255,255,255,0.25)', flexShrink: 0 }}
    >
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
        <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.4"/>
        <text x="8" y="12" textAnchor="middle" fill="currentColor" fontSize="9" fontFamily="Inter,system-ui,sans-serif" fontWeight="600">i</text>
      </svg>
      {visible && ReactDOM.createPortal(
        <div style={{
          position: 'fixed', left: pos.x, top: pos.y, transform: 'translate(-50%, -100%)',
          background: '#1e1e2e', border: '1px solid rgba(255,255,255,0.12)',
          borderRadius: 7, padding: '8px 12px', maxWidth: 260,
          fontFamily: "'Inter',system-ui,sans-serif", fontSize: 12, lineHeight: 1.5,
          color: 'rgba(255,255,255,0.75)', boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
          zIndex: 9999, pointerEvents: 'none',
        }}>{text}</div>,
        document.body
      )}
    </span>
  );
}

function CopyBtn({ text, onAfterCopy }: { text: string; onAfterCopy?: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={e => {
        e.stopPropagation();
        navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
        onAfterCopy?.();
      }}
      title="Copy"
      style={{ flexShrink: 0, background: 'none', border: 'none', color: copied ? '#22c55e' : 'rgba(255,255,255,0.35)', cursor: 'pointer', padding: '2px 4px', borderRadius: 3, display: 'flex', alignItems: 'center', transition: 'color 0.15s' }}
    >
      {copied
        ? <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
        : <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
      }
    </button>
  );
}

const PROVIDER_OPTIONS: { key: UiProvider; label: string; hint: string }[] = [
  { key: 'claude', label: 'Claude', hint: '' },
  { key: 'opencode', label: 'OpenCode', hint: '' },
  { key: 'codex', label: 'Codex', hint: 'Embedded PTY running the `codex` CLI. Conversation appears once codex writes its first turn.' },
  { key: 'antigravity', label: 'Antigravity', hint: 'Gemini 4 Argon in the `agy` CLI, inside Overlord. Conversation appears after its first turn.' },
];

/** `claude --model` aliases; '' leaves the choice to claude's settings. */
const MODEL_OPTIONS = [
  { key: '', label: 'Default' },
  { key: 'fable', label: 'Fable' },
  { key: 'opus', label: 'Opus' },
  { key: 'sonnet', label: 'Sonnet' },
  { key: 'haiku', label: 'Haiku' },
];

const MODE_TOOLTIPS: Record<string, string> = {
  embedded: 'Spawns a PTY session managed entirely inside Overlord. No terminal window needed — inject messages, view output, and monitor state directly from the UI.',
  bridge: 'Opens Terminal.app with a named-pipe relay. Overlord can inject messages and track the session while you keep full terminal control.',
  plain: 'Opens Terminal.app running claude directly. No relay — Overlord monitors via session files only. Use when bridge is not needed.',
};

/**
 * Unified New Session dialog. Two variants:
 * - picker (no `fixedCwd`): directory browser expanded, used from the header "+".
 * - room (`fixedCwd` set): directory collapsed to the room path (expandable),
 *   with the room-scoped name prefix input.
 */
export function SpawnDialog({ kind = 'session', open, onClose, onSpawn, fixedCwd, defaultPath, suggestedName, initialPrefix, onPrefixSaved, bridgePath, onCopyAndClose }: Props) {
  const isRoom = fixedCwd != null;
  // Room prefix is behind VITE_OVERLORD_ROOM_PREFIX — off by default, so the
  // input is hidden, nothing is saved, and no prefix reaches the spawned name.
  const prefixEnabled = isRoom && ROOM_PREFIX_ENABLED;
  const [currentPath, setCurrentPath] = useState(fixedCwd || defaultPath || '');
  const [pathInput, setPathInput] = useState(fixedCwd || defaultPath || '');
  const [dirExpanded, setDirExpanded] = useState(!isRoom);
  const [dirs, setDirs] = useState<string[]>([]);
  const [parent, setParent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sessionName, setSessionName] = useState(suggestedName || '');
  const [prefix, setPrefix] = useState(initialPrefix || '');
  // Opens on the global default for new sessions (Settings → New sessions).
  const spawnDefault = useSpawnDefault();
  const [mode, setMode] = useState<TerminalSpawnMode>(spawnDefault.mode);
  const [uiProvider, setUiProvider] = useState<UiProvider>(spawnDefault.provider);
  const [model, setModel] = useState('');
  const [savingDefault, setSavingDefault] = useState(false);
  // "Title from the first N words" — a saved global setting, not per dialog.
  const autoTitle = useAutoTitle();
  const [wordsDraft, setWordsDraft] = useState<string | null>(null);
  const availability = useProviderAvailability();
  const [fetchedBridgePath, setFetchedBridgePath] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const pathInputRef = useRef<HTMLInputElement>(null);
  const markerRef = useRef(Math.random().toString(36).slice(2, 10));
  const prefixSavedRef = useRef(initialPrefix || '');
  const prefixDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Reset per-open state (App keeps the dialog mounted with open=false;
  // Room mounts it conditionally, where initializers already handle this).
  useEffect(() => {
    if (!open) return;
    if (suggestedName) setSessionName(suggestedName);
    setUiProvider(spawnDefault.provider);
    setMode(spawnDefault.mode);
    setModel('');
    if (isRoom) {
      setCurrentPath(fixedCwd!);
      setPathInput(fixedCwd!);
      setDirExpanded(false);
      setPrefix(initialPrefix || '');
      prefixSavedRef.current = initialPrefix || '';
    } else {
      setCurrentPath(defaultPath || '');
      setPathInput(defaultPath || '');
      setDirExpanded(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Room variant: debounce-save the prefix to /api/room-config as it's typed.
  useEffect(() => {
    if (!prefixEnabled || !open) return;
    if (prefix === prefixSavedRef.current) return;
    if (prefixDebounceRef.current) clearTimeout(prefixDebounceRef.current);
    prefixDebounceRef.current = setTimeout(() => {
      prefixDebounceRef.current = null;
      const value = prefix;
      fetch('/api/room-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: fixedCwd, prefix: value }),
      }).then(r => {
        if (r.ok) {
          prefixSavedRef.current = value;
          onPrefixSaved?.(value);
        }
      }).catch(() => {});
    }, 500);
    return () => {
      if (prefixDebounceRef.current) {
        clearTimeout(prefixDebounceRef.current);
        prefixDebounceRef.current = null;
      }
    };
  }, [prefix, prefixEnabled, open, fixedCwd, onPrefixSaved]);

  // Fetch directories only while the browser is expanded.
  useEffect(() => {
    if (!open || !dirExpanded) return;
    // The open-reset sets currentPath to the room's folder in the same commit
    // this effect first runs with the previous (often empty) path. Without
    // the cancel, that stale request — empty path → the server's own cwd —
    // can land last and overwrite the room's folder.
    let cancelled = false;
    setLoading(true);
    setError(null);
    const url = currentPath
      ? `/api/directories?path=${encodeURIComponent(currentPath)}`
      : '/api/directories';
    fetch(url)
      .then(res => res.json())
      .then(data => {
        if (cancelled) return;
        if (data.error) {
          setError(data.error);
          setDirs([]);
          setParent(null);
        } else {
          setDirs(data.dirs);
          setParent(data.parent);
          setCurrentPath(data.current);
          setPathInput(data.current);
          if (!suggestedName) {
            const basename = data.current.split(/[\\/]/).filter(Boolean).pop() || 'New';
            setSessionName(prev => prev || basename);
          }
        }
      })
      .catch(() => { if (!cancelled) setError('Failed to fetch directories'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPath, open, dirExpanded]);

  // Bridge path fallback when the caller doesn't supply one (room variant).
  useEffect(() => {
    if (!open || bridgePath) return;
    fetch('/api/info')
      .then(r => r.json())
      .then((info: { bridgePath?: string }) => { if (info.bridgePath) setFetchedBridgePath(info.bridgePath); })
      .catch(() => {});
  }, [open, bridgePath]);

  const navigateTo = useCallback((path: string) => {
    setCurrentPath(path);
    if (!suggestedName) {
      const basename = path.split(/[\\/]/).filter(Boolean).pop() || 'New';
      setSessionName(basename);
    }
  }, [suggestedName]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    setTimeout(() => {
      if (isRoom) { nameInputRef.current?.focus(); nameInputRef.current?.select(); }
      else pathInputRef.current?.focus();
    }, 100);
  }, [open, isRoom]);

  const availableModes: TerminalSpawnMode[] =
    uiProvider === 'claude' ? ['embedded', 'bridge', 'plain'] : ['embedded'];

  useEffect(() => {
    if (!availableModes.includes(mode)) setMode('embedded');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uiProvider]);

  if (!open) return null;

  const segments = currentPath.split(/[\\/]/).filter(Boolean);
  const breadcrumbs: { label: string; path: string }[] = [];
  for (let i = 0; i < segments.length; i++) {
    const pathParts = segments.slice(0, i + 1);
    const fullPath = i === 0 && /^[A-Za-z]:$/.test(pathParts[0])
      ? pathParts[0] + '\\'
      : '/' + pathParts.join('/');
    breadcrumbs.push({ label: segments[i], path: fullPath });
  }

  const effPrefix = prefixEnabled ? prefix : '';
  const fullName = (effPrefix + sessionName).trim();
  const safeName = fullName.replace(/["\s]/g, '-');
  const effBridgePath = bridgePath ?? fetchedBridgePath;
  const bridgeBin = effBridgePath ? `"${effBridgePath}"` : 'overlord-bridge';
  const marker = markerRef.current;
  const effectiveMode = kind === 'session' ? (availableModes.includes(mode) ? mode : 'embedded') : kind;

  // Bridge and Direct start outside Overlord, so nothing there can be titled.
  const autoTitleAvailable = kind === 'session' && effectiveMode === 'embedded';
  const autoTitleOn = autoTitleAvailable && autoTitle.enabled;

  const selectedProvider: SessionProvider =
    uiProvider === 'opencode' ? 'opencode' : uiProvider === 'codex' ? 'codex' : uiProvider === 'antigravity' ? 'antigravity' : 'claude';

  const claudeModel = kind === 'session' && uiProvider === 'claude' && model ? model : undefined;
  const modelFlag = claudeModel ? ` --model ${claudeModel}` : '';

  const providerInfo = kind === 'session' ? availability?.providers?.[uiProvider] : undefined;
  const providerMissing = kind === 'session' && isProviderMissing(uiProvider, availability);
  const handleInstall = () => {
    if (!currentPath || !providerInfo?.installCmd) return;
    requestProviderInstall({ cwd: currentPath, name: effPrefix + sessionName.trim(), mode: effectiveMode, provider: selectedProvider });
    onClose();
  };

  const handleSpawn = () => {
    if (!currentPath || !sessionName.trim() || providerMissing) return;
    onSpawn(currentPath, effPrefix + sessionName.trim(), effectiveMode, selectedProvider, effPrefix, claudeModel);
  };

  // Global default for new sessions: on when the selection matches it. Turning
  // it on saves right away — no Spawn needed.
  const isDefault = spawnDefault.mode === effectiveMode && spawnDefault.provider === uiProvider;
  const saveDefault = () => {
    if (kind !== 'session' || isDefault || savingDefault) return;
    setSavingDefault(true);
    void saveSpawnDefault(uiProvider, effectiveMode).finally(() => setSavingDefault(false));
  };

  const modeRows = [
    { key: 'embedded', label: 'Overlord', cmd: null },
    { key: 'bridge',   label: 'Bridge',   cmd: currentPath && fullName && uiProvider === 'claude' ? `cd "${currentPath}" && ${bridgeBin} --pipe overlord-${marker} -- claude --name "${safeName}___BRG:${marker}"${modelFlag}` : null },
    { key: 'plain',    label: 'Direct',   cmd: currentPath && fullName && uiProvider === 'claude' ? `cd "${currentPath}" && claude --name "${fullName}"${modelFlag}` : null },
  ] as { key: TerminalSpawnMode; label: string; cmd: string | null }[];
  const visibleModeRows = modeRows.filter(row => availableModes.includes(row.key));

  return ReactDOM.createPortal(
    <div className={styles.backdrop} onClick={onClose}>
      <div className={styles.dialog} onClick={e => e.stopPropagation()}>
        <div className={styles.header}>
          <h2 className={styles.title}>{kind === 'note' ? 'New Note' : kind === 'raw' ? 'New Shell' : 'New Session'}</h2>
          <button className={styles.closeBtn} onClick={onClose}>&times;</button>
        </div>

        {/* Directory — collapsed row (room) or full browser (picker / expanded) */}
        {!dirExpanded ? (
          <div
            className={styles.dirCollapsed}
            onClick={() => setDirExpanded(true)}
            title="Change directory"
          >
            <span className={styles.dirCollapsedPath}>{currentPath}</span>
            <span className={styles.dirChevron}>
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="2 3 5 6 8 3" />
              </svg>
            </span>
          </div>
        ) : (
          <>
            <div className={styles.pathRow}>
              <input
                ref={pathInputRef}
                className={styles.pathInput}
                value={pathInput}
                onChange={e => setPathInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') navigateTo(pathInput); }}
                placeholder="Enter directory path..."
                spellCheck={false}
              />
              <button className={styles.goBtn} onClick={() => navigateTo(pathInput)}>Go</button>
            </div>

            <div className={styles.breadcrumbs}>
              {breadcrumbs.map((bc, i) => (
                <React.Fragment key={i}>
                  {i > 0 && <span className={styles.breadcrumbSep}>/</span>}
                  <button className={styles.breadcrumbBtn} onClick={() => navigateTo(bc.path)}>{bc.label}</button>
                </React.Fragment>
              ))}
            </div>

            <div className={styles.dirList}>
              {error && <div className={styles.error}>{error}</div>}
              {loading && <div className={styles.loading}>Loading...</div>}
              {!loading && !error && (
                <>
                  {parent && (
                    <button className={styles.dirItem} onClick={() => navigateTo(parent)}>
                      <span className={styles.dirName}>..</span>
                    </button>
                  )}
                  {dirs.map(dir => (
                    <button key={dir} className={styles.dirItem} onClick={() => navigateTo(currentPath + '/' + dir)}>
                      <span className={styles.dirName}>{dir}</span>
                    </button>
                  ))}
                  {dirs.length === 0 && !parent && <div className={styles.emptyDir}>No subdirectories</div>}
                </>
              )}
            </div>
          </>
        )}

        {/* Name row (+ room prefix) */}
        <div className={styles.config} style={{ paddingBottom: 0 }}>
          <div className={styles.configRow}>
            <label className={styles.label}>Name</label>
            <div style={{ display: 'flex', gap: 4, flex: 1 }}>
              {prefixEnabled && (
                <input
                  className={`${styles.nameInput} ${styles.prefixInput}`}
                  value={prefix}
                  onChange={e => setPrefix(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') handleSpawn(); }}
                  placeholder="prefix…"
                  spellCheck={false}
                  title="Session prefix — saved for this room"
                  style={{ fontStyle: prefix ? 'normal' : 'italic' }}
                />
              )}
              <input
                ref={nameInputRef}
                className={styles.nameInput}
                value={sessionName}
                onChange={e => setSessionName(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') handleSpawn(); }}
                placeholder="Session name..."
                spellCheck={false}
                disabled={autoTitleOn}
                title={autoTitleOn ? 'Temporary name — replaced by the first words of your first message' : undefined}
                style={{ flex: 1 }}
              />
            </div>
          </div>
        </div>

        {kind === 'session' && (
          <div className={`${styles.autoTitleRow} ${autoTitleAvailable ? '' : styles.autoTitleOff}`}
            title={autoTitleAvailable ? undefined : 'Only for sessions that run inside Overlord'}>
            <label className={styles.autoTitleLabel}>
              <input
                type="checkbox"
                checked={autoTitleOn}
                disabled={!autoTitleAvailable}
                onChange={e => void saveAutoTitle({ ...autoTitle, enabled: e.target.checked })}
              />
              Title from the first
            </label>
            <input
              type="number"
              min={1}
              max={20}
              className={styles.autoTitleWords}
              aria-label="Number of words in the title"
              value={wordsDraft ?? autoTitle.words}
              disabled={!autoTitleOn}
              onChange={e => {
                setWordsDraft(e.target.value);
                const words = parseAutoTitleWords(e.target.value);
                if (words) void saveAutoTitle({ ...autoTitle, words });
              }}
              onBlur={() => setWordsDraft(null)}
              onKeyDown={e => { if (e.key === 'Enter') handleSpawn(); }}
            />
            <span>words of the first message</span>
          </div>
        )}

        {kind === 'session' && <>
        {/* Provider row */}
        <div className={styles.config} style={{ paddingBottom: 0, paddingTop: 10 }}>
          <div className={styles.configRow}>
            <label className={styles.label}>Provider</label>
            <div style={{ display: 'flex', gap: 8, flex: 1, alignItems: 'center' }}>
              {PROVIDER_OPTIONS.map(option => (
                <button
                  key={option.key}
                  type="button"
                  className={`${styles.providerBtn} ${uiProvider === option.key ? styles.providerBtnActive : ''} ${isProviderMissing(option.key, availability) ? styles.providerBtnMissing : ''}`}
                  onClick={() => setUiProvider(option.key)}
                  title={isProviderMissing(option.key, availability) ? `${option.label} CLI is not installed` : undefined}
                >
                  {option.label}
                  {isProviderMissing(option.key, availability) && <span className={styles.providerMissingTag} aria-label="not installed" />}
                </button>
              ))}
            </div>
          </div>
        </div>
        {providerMissing && providerInfo && (
          <div className={styles.providerNotice} role="alert">
            <div className={styles.providerNoticeText}>
              <div className={styles.providerNoticeTitle}>{providerInfo.label} CLI is not installed</div>
              <div className={styles.providerNoticeBody}>
                {providerInfo.installCmd
                  ? availability?.npmAvailable === false
                    ? <>npm not found — install Node.js first, then run <code>{providerInfo.installCmd}</code>.</>
                    : <>Install it with <code>{providerInfo.installCmd}</code> — Overlord runs it in a terminal and then starts this session.</>
                  : providerInfo.installHint ?? 'Install it and make sure it is on PATH.'}
              </div>
            </div>
            <div className={styles.providerNoticeActions}>
              {providerInfo.installCmd && availability?.npmAvailable !== false && (
                <button type="button" className={styles.providerInstallBtn} onClick={handleInstall} disabled={!currentPath || !sessionName.trim()}>Install &amp; spawn</button>
              )}
              {!providerInfo.installCmd && providerInfo.docsUrl && (
                <a className={styles.providerDocsLink} href={providerInfo.docsUrl} target="_blank" rel="noreferrer">How to install</a>
              )}
              <button type="button" className={styles.providerRecheckBtn} onClick={() => void loadProviderAvailability(true)} title="Look for the CLI again (after installing it yourself)">Check again</button>
            </div>
          </div>
        )}

        {uiProvider === 'claude' && (
          <div className={styles.config} style={{ paddingBottom: 0, paddingTop: 10 }}>
            <div className={styles.configRow}>
              <span className={styles.label}>Model</span>
              <div role="group" aria-label="Model" style={{ display: 'flex', gap: 8, flex: 1, alignItems: 'center' }}>
                {MODEL_OPTIONS.map(option => (
                  <button
                    key={option.key}
                    type="button"
                    className={`${styles.providerBtn} ${model === option.key ? styles.providerBtnActive : ''}`}
                    aria-pressed={model === option.key}
                    onClick={() => setModel(option.key)}
                    title={option.key ? `claude --model ${option.key}` : "The model from Claude's own settings"}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Mode rows */}
        <div className={styles.modeRows}>
          {visibleModeRows.map(({ key, label, cmd }) => {
            const active = effectiveMode === key;
            return (
              <div
                key={key}
                className={`${styles.modeRow} ${active ? styles.modeRowActive : ''}`}
                onClick={() => setMode(key)}
              >
                <span style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                  <span className={`${styles.modeRowLabel} ${active ? styles.modeRowLabelActive : ''}`} style={{ width: 'auto', minWidth: 56 }}>{label}</span>
                  <InfoTooltip text={MODE_TOOLTIPS[key] ?? ''} />
                </span>
                {cmd ? (
                  <>
                    <code className={`${styles.modeRowCmd} ${active ? styles.modeRowCmdActive : ''}`}>{cmd}</code>
                    <CopyBtn text={cmd} onAfterCopy={onCopyAndClose ? () => { onClose(); onCopyAndClose(); } : undefined} />
                  </>
                ) : (
                  <span className={styles.modeRowHint}>Spawns a PTY session managed inside Overlord</span>
                )}
              </div>
            );
          })}
        </div>

        </>}
        {/* Actions */}
        <div className={styles.actions}>
          {kind === 'session' && (
            <button
              type="button"
              role="switch"
              aria-checked={isDefault}
              className={`${styles.defaultToggle} ${isDefault ? styles.defaultToggleOn : ''}`}
              onClick={saveDefault}
              disabled={savingDefault}
              title={isDefault
                ? 'New sessions (quick spawn +⚡, Fast session) use this provider and mode — change in Settings → New sessions'
                : 'Make this provider and mode the default for all new sessions — saved immediately'}
            >
              <span className={styles.defaultTrack}><span className={styles.defaultThumb} /></span>
              Default for new sessions
            </button>
          )}
          <button className={styles.cancelBtn} onClick={onClose}>Cancel</button>
          <button
            className={styles.spawnBtn}
            onClick={handleSpawn}
            disabled={!currentPath || !sessionName.trim() || providerMissing}
            title={providerMissing ? `${providerInfo?.label ?? 'This provider'} CLI is not installed` : undefined}
          >{kind === 'session' ? 'Spawn' : 'Create'}</button>
        </div>
      </div>
    </div>,
    document.body
  );
}
