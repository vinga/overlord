import { useCallback, useEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import type { SessionProvider } from '../types';
import {
  PROVIDER_INSTALLED_EVENT,
  PROVIDER_INSTALL_REQUEST_EVENT,
  PROVIDER_MISSING_EVENT,
  TERMINAL_ERROR_EVENT,
  getProviderAvailability,
  loadProviderAvailability,
  type PendingSpawn,
  type ProviderMissingDetail,
} from '../lib/providerAvailability';
import styles from './ProviderNotices.module.css';

type NoticeKind = 'missing' | 'installing' | 'installed' | 'failed' | 'error';

interface Notice {
  id: number;
  kind: NoticeKind;
  title: string;
  text?: string;
  provider?: SessionProvider;
  pending?: PendingSpawn;
  requestId?: string;
}

/** Auto-dismiss after this long; missing / installing / failed stay until handled. */
const TTL_MS: Partial<Record<NoticeKind, number>> = { installed: 6_000, error: 12_000 };

const FALLBACK_LABEL: Partial<Record<SessionProvider, string>> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', antigravity: 'Antigravity' };

function labelOf(p: SessionProvider): string {
  return getProviderAvailability()?.providers?.[p]?.label ?? FALLBACK_LABEL[p] ?? p;
}

interface Props {
  /** Run the provider's install in a visible terminal. */
  onInstall: (provider: SessionProvider, cwd: string, requestId: string) => void;
  /** Start a spawn that waited on an install. */
  onSpawn: (pending: PendingSpawn) => void;
  /** Folder for an install with no pending spawn (resume, error from elsewhere). */
  fallbackCwd?: string;
}

/**
 * Top-right stack for spawn problems: "<provider> CLI is not installed" with an
 * Install button, the install's progress and result, and every other
 * `terminal:error` (before, those reached only the browser console).
 */
export function ProviderNotices({ onInstall, onSpawn, fallbackCwd }: Props) {
  const [notices, setNotices] = useState<Notice[]>([]);
  const noticesRef = useRef(notices);
  noticesRef.current = notices;
  const nextId = useRef(1);
  const onSpawnRef = useRef(onSpawn);
  onSpawnRef.current = onSpawn;

  const dismiss = useCallback((id: number) => setNotices((prev) => prev.filter((n) => n.id !== id)), []);

  /** One notice per provider: a new state replaces the old one. */
  const upsertProvider = useCallback((provider: SessionProvider, patch: Omit<Notice, 'id' | 'provider'>) => {
    setNotices((prev) => {
      const rest = prev.filter((n) => n.provider !== provider);
      return [...rest, { id: nextId.current++, provider, ...patch }];
    });
  }, []);

  const showMissing = useCallback((provider: SessionProvider, pending?: PendingSpawn) => {
    upsertProvider(provider, { kind: 'missing', title: `${labelOf(provider)} CLI is not installed`, pending });
  }, [upsertProvider]);

  useEffect(() => {
    const onMissing = (e: Event) => {
      const d = (e as CustomEvent<ProviderMissingDetail>).detail;
      if (d?.provider) showMissing(d.provider, d.pending);
    };
    const onError = (e: Event) => {
      const msg = (e as CustomEvent<{ message?: string; code?: string; provider?: SessionProvider; cwd?: string; name?: string }>).detail;
      if (!msg) return;
      if (msg.code === 'provider-missing' && msg.provider) {
        // The client thought it was installed (stale state) — look again.
        void loadProviderAvailability(true);
        const pending = msg.cwd ? { cwd: msg.cwd, name: msg.name ?? '', mode: 'embedded' as const, provider: msg.provider } : undefined;
        showMissing(msg.provider, pending);
        return;
      }
      setNotices((prev) => [...prev, { id: nextId.current++, kind: 'error', title: 'Terminal error', text: msg.message ?? 'Unknown error' }]);
    };
    const onInstalled = (e: Event) => {
      const d = (e as CustomEvent<{ requestId?: string; provider?: SessionProvider; ok?: boolean; message?: string }>).detail;
      if (!d?.provider) return;
      const provider = d.provider;
      const current = noticesRef.current.find((n) => n.provider === provider && n.kind === 'installing' && (!d.requestId || n.requestId === d.requestId));
      if (!current) return;
      const next: Notice = d.ok
        ? {
          id: nextId.current++, kind: 'installed', provider, title: `${labelOf(provider)} installed`,
          text: current.pending ? `Starting “${current.pending.name || 'session'}”…` : 'You can start a session now.',
        }
        : {
          id: nextId.current++, kind: 'failed', provider, pending: current.pending,
          title: `${labelOf(provider)} install failed`, text: d.message ?? 'See the install terminal for details.',
        };
      setNotices((prev) => [...prev.filter((n) => n.id !== current.id), next]);
      if (d.ok && current.pending) onSpawnRef.current(current.pending);
    };
    window.addEventListener(PROVIDER_MISSING_EVENT, onMissing);
    window.addEventListener(TERMINAL_ERROR_EVENT, onError);
    window.addEventListener(PROVIDER_INSTALLED_EVENT, onInstalled);
    return () => {
      window.removeEventListener(PROVIDER_MISSING_EVENT, onMissing);
      window.removeEventListener(TERMINAL_ERROR_EVENT, onError);
      window.removeEventListener(PROVIDER_INSTALLED_EVENT, onInstalled);
    };
  }, [showMissing]);

  const install = useCallback((n: Notice) => {
    if (!n.provider) return;
    const cwd = n.pending?.cwd || fallbackCwd;
    if (!cwd) return;
    const requestId = `install-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    upsertProvider(n.provider, {
      kind: 'installing', title: `Installing ${labelOf(n.provider)}…`,
      text: `Progress shows in the “Install ${labelOf(n.provider)}” terminal.`, pending: n.pending, requestId,
    });
    onInstall(n.provider, cwd, requestId);
  }, [fallbackCwd, onInstall, upsertProvider]);

  useEffect(() => {
    const onRequest = (e: Event) => {
      const pending = (e as CustomEvent<PendingSpawn>).detail;
      if (pending?.provider) install({ id: 0, kind: 'missing', title: '', provider: pending.provider, pending });
    };
    window.addEventListener(PROVIDER_INSTALL_REQUEST_EVENT, onRequest);
    return () => window.removeEventListener(PROVIDER_INSTALL_REQUEST_EVENT, onRequest);
  }, [install]);

  if (notices.length === 0) return null;
  return ReactDOM.createPortal(
    <div className={styles.stack}>
      {notices.map((n) => <NoticeCard key={n.id} notice={n} onDismiss={dismiss} onInstall={install} canInstallHere={!!(n.pending?.cwd || fallbackCwd)} />)}
    </div>,
    document.body,
  );
}

function NoticeCard({ notice, onDismiss, onInstall, canInstallHere }: {
  notice: Notice;
  onDismiss: (id: number) => void;
  onInstall: (n: Notice) => void;
  canInstallHere: boolean;
}) {
  const ttl = TTL_MS[notice.kind];
  useEffect(() => {
    if (!ttl) return;
    const t = setTimeout(() => onDismiss(notice.id), ttl);
    return () => clearTimeout(t);
  }, [ttl, notice.id, onDismiss]);

  const availability = getProviderAvailability();
  const info = notice.provider ? availability?.providers?.[notice.provider] : undefined;
  const isProblem = notice.kind === 'missing' || notice.kind === 'failed' || notice.kind === 'error';
  const canInstall = (notice.kind === 'missing' || notice.kind === 'failed') && !!info?.installCmd;
  const npmMissing = canInstall && availability?.npmAvailable === false;

  return (
    <div className={`${styles.toast} ${isProblem ? styles.problem : ''} ${notice.kind === 'installed' ? styles.success : ''}`} role={isProblem ? 'alert' : 'status'}>
      <span className={styles.icon}>
        {notice.kind === 'installing' ? <span className={styles.spinner} />
          : notice.kind === 'installed' ? (
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>
          ) : (
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 8v4M12 16h.01" /></svg>
          )}
      </span>
      <div className={styles.body}>
        <div className={styles.title}>{notice.title}</div>
        {notice.kind === 'missing' && (
          <div className={styles.text}>
            {info?.installCmd
              ? npmMissing
                ? <>npm not found — install Node.js first, then run <code className={styles.code}>{info.installCmd}</code>.</>
                : <>Overlord can install it for you with <code className={styles.code}>{info.installCmd}</code>{notice.pending ? ', then start your session.' : '.'}</>
              : <>{info?.installHint ?? 'Install it and make sure it is on PATH.'}</>}
          </div>
        )}
        {notice.kind !== 'missing' && notice.text && <div className={styles.text}>{notice.text}</div>}
        {(canInstall || info?.docsUrl || notice.kind !== 'installing') && (
          <div className={styles.actions}>
            {canInstall && !npmMissing && canInstallHere && (
              <button type="button" className={styles.primary} onClick={() => onInstall(notice)}>
                {notice.kind === 'failed' ? 'Try again' : 'Install'}
              </button>
            )}
            {!canInstall && info?.docsUrl && (notice.kind === 'missing') && (
              <a className={styles.link} href={info.docsUrl} target="_blank" rel="noreferrer">How to install</a>
            )}
            <button type="button" className={styles.secondary} onClick={() => onDismiss(notice.id)}>Dismiss</button>
          </div>
        )}
      </div>
    </div>
  );
}
