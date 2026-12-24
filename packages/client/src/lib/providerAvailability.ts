import { useSyncExternalStore } from 'react';
import type { SessionProvider, TerminalSpawnMode } from '../types';

/** Mirrors server `pty/providerAvailability.ts` (`GET /api/providers`). */
export interface ProviderInfo {
  installed: boolean;
  path?: string;
  label: string;
  installCmd?: string;
  docsUrl?: string;
  installHint?: string;
}

export interface ProviderAvailability {
  providers: Partial<Record<SessionProvider, ProviderInfo>>;
  npmAvailable: boolean;
}

/** A spawn waiting on a provider install; started again once it succeeds. */
export interface PendingSpawn {
  cwd: string;
  name: string;
  mode: TerminalSpawnMode;
  provider: SessionProvider;
  group?: string;
}

/** Window event the notice stack listens to: show "<provider> is not installed". */
export const PROVIDER_MISSING_EVENT = 'overlord:provider-missing';
/** Window event for every `terminal:error` (detail = the message). */
export const TERMINAL_ERROR_EVENT = 'overlord:terminal-error';
/** Window event for `provider:installed` (detail = the message). */
export const PROVIDER_INSTALLED_EVENT = 'overlord:provider-installed';

export interface ProviderMissingDetail {
  provider: SessionProvider;
  pending?: PendingSpawn;
}

let state: ProviderAvailability | null = null;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

export function setProviderAvailability(next: ProviderAvailability | null | undefined): void {
  if (!next || typeof next !== 'object' || !next.providers) return;
  state = next;
  emit();
}

export function getProviderAvailability(): ProviderAvailability | null {
  return state;
}

/** Fetch `/api/providers` (once unless `refresh`). Failures leave the state unknown. */
export function loadProviderAvailability(refresh = false): Promise<void> {
  if (inflight && !refresh) return inflight;
  if (state && !refresh) return Promise.resolve();
  const p = fetch(`/api/providers${refresh ? '?refresh=1' : ''}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => setProviderAvailability(data as ProviderAvailability | null))
    .catch(() => { /* server down — unknown, spawns go through and the server guard answers */ })
    .finally(() => { if (inflight === p) inflight = null; });
  inflight = p;
  return p;
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  if (!state) void loadProviderAvailability();
  return () => { listeners.delete(l); };
}

export function useProviderAvailability(): ProviderAvailability | null {
  return useSyncExternalStore(subscribe, getProviderAvailability, getProviderAvailability);
}

/** True only when the server said the CLI is missing; unknown counts as present. */
export function isProviderMissing(provider: SessionProvider, a: ProviderAvailability | null = state): boolean {
  return a?.providers?.[provider]?.installed === false;
}

/** Window event: install `pending.provider` now, then start `pending`. */
export const PROVIDER_INSTALL_REQUEST_EVENT = 'overlord:provider-install-request';

export function requestProviderInstall(pending: PendingSpawn): void {
  window.dispatchEvent(new CustomEvent<PendingSpawn>(PROVIDER_INSTALL_REQUEST_EVENT, { detail: pending }));
}

export function showProviderMissing(detail: ProviderMissingDetail): void {
  window.dispatchEvent(new CustomEvent<ProviderMissingDetail>(PROVIDER_MISSING_EVENT, { detail }));
}
