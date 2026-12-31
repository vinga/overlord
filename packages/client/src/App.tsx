import React, { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { isBusy, requestStop } from './lib/stopRequest';
import { StopWhileWorkingDialog } from './components/StopWhileWorkingDialog';
import { useArchiveCounts } from './hooks/useArchiveCounts';
import { useOfficeData } from './hooks/useOfficeData';
import { useTerminal } from './hooks/useTerminal';
import { useCustomNames } from './hooks/useCustomNames';
import { useRoomOrder } from './hooks/useRoomOrder';
import { useLayoutSync } from './hooks/useLayoutSync';
import { useOrientation, useDockMode } from './hooks/useOrientation';
import { setJiraBaseUrl } from './hooks/useJiraBaseUrl';
import { setJiraMeta } from './hooks/useJiraMeta';
import { setPrMeta } from './hooks/usePrMeta';
import { expandRoom } from './hooks/useRoomCollapsed';
import { OPEN_ROOM_TAB_EVENT } from './lib/roomPanelTab';
import { SESSION_CONTINUED_EVENT } from './lib/sessionContinuation';
import { useMacOnDevice, useVoiceAgent } from './hooks/useVoiceAgent';
import { effectiveEngine, parseLanguages, resolveVoiceConfig } from './lib/voiceConfig';
import type { VoiceDispatch, VoiceWorker } from './lib/resolveVoiceTarget';
import { VoicePill } from './components/VoicePill';
import { VoiceStatusChip } from './components/VoiceStatusChip';
import { useReplySpeaker, type ReplyWorker } from './hooks/useReplySpeaker';
import { playCue } from './lib/voiceSounds';
import { setDictation, requestDictationSubmit } from './lib/dictationStore';

import type { ArchiveEntry, Session, SessionProvider, TerminalMessage, TerminalSpawnMode } from './types';
import { Office } from './components/Office';
import { DetailPanel, setJiraProjects } from './components/DetailPanel';
import { PtyTerminalPanel } from './components/PtyTerminalPanel';
import { NotePanel } from './components/NotePanel';
import { RoomPanel } from './components/RoomPanel';
import { SessionContextPanel } from './components/SessionContextPanel';
import { ROOM_GRID_ENABLED } from './config/featureFlags';
import { Room as RoomCard } from './components/Room';
import { LogsPage } from './components/LogsPage';
import { SpawnDialog } from './components/SpawnDialog';
import { AdvancedSearchPopup } from './components/AdvancedSearchPopup';
import { SettingsModal, type PageId } from './components/SettingsModal';
import type { GlobalSettings } from './types';
import { SESSION_NAMES, pickSessionName, resolveQuickSpawn, setSpawnDefault, getAutoTitle, setAutoTitle } from './components/quickSpawn';
import type { Room } from './types';
import { useWaitingSessions, nextWaiting } from './hooks/useWaitingSessions';
import { ProviderNotices } from './components/ProviderNotices';
import { isProviderMissing, showProviderMissing, type PendingSpawn } from './lib/providerAvailability';

function StatsModal({ onClose }: { onClose: () => void }) {
  const [json, setJson] = useState<string>('Loading…');

  useEffect(() => {
    fetch('/api/stats')
      .then(r => r.json())
      .then(data => setJson(JSON.stringify(data, null, 2)))
      .catch(e => setJson(String(e)));
  }, []);

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }} onClick={onClose}>
      <div style={{ background: 'var(--bg, #18181b)', border: '1px solid var(--border, #333)', borderRadius: 10, padding: '20px 24px', width: 520, maxWidth: '90vw', display: 'flex', flexDirection: 'column', gap: 12 }} onClick={e => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ fontWeight: 600, fontSize: 14 }}>Stats</span>
          <button onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'inherit', opacity: 0.5, fontSize: 18, lineHeight: 1 }}>×</button>
        </div>
        <textarea
          readOnly
          value={json}
          style={{ fontFamily: 'monospace', fontSize: 12, background: 'var(--bg-secondary, #111)', border: '1px solid var(--border, #333)', borderRadius: 6, padding: '10px 12px', resize: 'vertical', minHeight: 320, color: 'inherit', width: '100%', boxSizing: 'border-box' }}
        />
      </div>
    </div>
  );
}

export function App() {
  const archiveCounts = useArchiveCounts();
  const [spawnKind, setSpawnKind] = useState<'session' | 'note' | 'raw'>('session');
  const [view, setView] = useState<'office' | 'logs'>(() => {
    return window.location.hash.startsWith('#logs') ? 'logs' : 'office';
  });
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(() => {
    const m = window.location.hash.match(/^#session\/([^/]+)/);
    return m ? m[1] : null;
  });
  const [selectedSubagentId, setSelectedSubagentId] = useState<string | undefined>(() => {
    const m = window.location.hash.match(/^#session\/[^/]+\/([^/]+)/);
    return m ? m[1] : undefined;
  });
  const [activePtySessionId, setActivePtySessionId] = useState<string | null>(null);
  const [scrollTarget, setScrollTarget] = useState<{ sessionId: string; timestamp: string; query?: string } | null>(null);
  const [selectionNonce, setSelectionNonce] = useState(0);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [pendingSpawnName, setPendingSpawnName] = useState('');
  const [spawnCwd, setSpawnCwd] = useState<string | null>(null);
  const [terminalSpawnCwd, setTerminalSpawnCwd] = useState<string | null>(null);
  const [terminalSpawnMode, setTerminalSpawnMode] = useState<TerminalSpawnMode>('bridge');
  const [showDirectoryPicker, setShowDirectoryPicker] = useState(false);
  const [showAdvancedSearch, setShowAdvancedSearch] = useState(false);
  const [advancedSearchInitialQuery, setAdvancedSearchInitialQuery] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const [showStats, setShowStats] = useState(false);
  const [archivedSession, setArchivedSession] = useState<Session | null>(null);
  const [dirPickerSuggestedName, setDirPickerSuggestedName] = useState('');
  // Set when the dialog was opened from a room's "+" in the side list.
  const [dirPickerCwd, setDirPickerCwd] = useState<string | null>(null);
  // Group the new session is filed under (the room list's group "+").
  const [dirPickerGroup, setDirPickerGroup] = useState<string | null>(null);
  const [pendingSpawns, setPendingSpawns] = useState<Array<{ id: string; cwd: string; fullName: string; startedAt: number }>>([]);
  const { rename, migrateSession: migrateNames, pendingRenames, reconcilePendingRenames } = useCustomNames();
  const { migrateSession: migrateRoomOrder } = useRoomOrder();

  const [panelWidth, setPanelWidth] = useState<number>(() => {
    const saved = localStorage.getItem('overlord:panelWidth');
    const maxWidth = Math.max(900, window.innerWidth - 80);
    return saved ? Math.max(320, Math.min(maxWidth, parseInt(saved, 10))) : 680;
  });
  const [panelHeight, setPanelHeight] = useState<number>(() => {
    const saved = localStorage.getItem('overlord:panelHeight');
    const maxHeight = Math.max(240, window.innerHeight - 160);
    return saved ? Math.max(240, Math.min(maxHeight, parseInt(saved, 10))) : Math.round(window.innerHeight * 0.5);
  });

  // Dock side: preference wins; `auto` follows viewport orientation.
  const orientation = useOrientation();
  const [dockMode] = useDockMode();
  // Without the room grid the panel fills the office, so there is nothing to
  // share the screen with: a bottom dock would only leave empty space below it.
  const dock = !ROOM_GRID_ENABLED ? 'right' : dockMode === 'auto' ? (orientation === 'portrait' ? 'bottom' : 'right') : dockMode;
  const panelSize = dock === 'bottom' ? panelHeight : panelWidth;
  const setPanelSize = dock === 'bottom' ? setPanelHeight : setPanelWidth;

  // Use a ref so the WS handler always sees the latest terminal message handler,
  // with zero render-cycle delay (avoids losing terminal:spawned on fast responses)
  const terminalHandlerRef = useRef<((msg: TerminalMessage) => void) | null>(null);
  const handleTerminalMessageStable = useCallback((msg: TerminalMessage) => {
    terminalHandlerRef.current?.(msg);
  }, []); // stable — no deps needed, reads ref at call time

  const handleSessionReplaced = useCallback((oldId: string, newId: string) => {
    // ovrId is stable across /clear — no need to migrate selectedSessionId.
    // Transfer custom name and room order (keyed by Claude UUID) to the new session ID.
    migrateNames(oldId, newId);
    migrateRoomOrder(oldId, newId);
  }, [migrateNames, migrateRoomOrder]);

  const { snapshot, connected, connecting, sendMessage } = useOfficeData(handleTerminalMessageStable, { onSessionReplaced: handleSessionReplaced, focusOvrId: selectedSessionId });
  useLayoutSync(snapshot?.settings);
  const terminal = useTerminal(sendMessage, (id) => setActivePtySessionId(id));

  useEffect(() => {
    setJiraBaseUrl(snapshot?.settings?.jiraBaseUrl);
  }, [snapshot?.settings?.jiraBaseUrl]);

  useEffect(() => {
    setJiraMeta(snapshot?.jiraMeta);
  }, [snapshot?.jiraMeta]);

  useEffect(() => {
    setPrMeta(snapshot?.prMeta);
  }, [snapshot?.prMeta]);

  // Feeds the inline-ticket matcher in the conversation feed. Clears the
  // markdown cache when the allowlist changes, so tokens follow the setting.
  useEffect(() => {
    setJiraProjects(snapshot?.settings?.jiraProjects);
  }, [snapshot?.settings?.jiraProjects]);

  // Global default provider/mode for new sessions — read by quick spawn and SpawnDialog.
  useEffect(() => {
    if (snapshot?.settings) setSpawnDefault(snapshot.settings.defaultProvider, snapshot.settings.defaultMode);
  }, [snapshot?.settings?.defaultProvider, snapshot?.settings?.defaultMode]);
  useEffect(() => {
    if (snapshot?.settings) setAutoTitle(snapshot.settings.autoTitle, snapshot.settings.autoTitleWords);
  }, [snapshot?.settings?.autoTitle, snapshot?.settings?.autoTitleWords]);

  const snapshotBridgeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const room of snapshot?.rooms ?? []) {
      for (const s of room.sessions) {
        if (s.sessionType === 'bridge') ids.add(s.overlordId ?? s.sessionId);
      }
    }
    return ids;
  }, [snapshot]);

  const isBridgeSession = useCallback(
    (ovrId: string) => terminal.isBridgeSession(ovrId) || snapshotBridgeIds.has(ovrId),
    [terminal, snapshotBridgeIds]
  );

  // Display names come from OverlordSession.proposedName via the snapshot,
  // with a short-lived optimistic overlay (`pendingRenames`) so the title
  // doesn't flicker back to the old name between the PUT and the next snapshot.
  // Empty pending value = the user cleared the name; we override with slug/
  // shortId so the stale proposedName fallback doesn't briefly resurface.
  const displayNames = useMemo(() => {
    const names: Record<string, string> = {};
    const sessionById: Record<string, { slug?: string; sessionId: string }> = {};
    if (snapshot) {
      for (const room of snapshot.rooms) {
        for (const s of room.sessions) {
          if (s.proposedName) names[s.sessionId] = s.proposedName;
          sessionById[s.sessionId] = s;
        }
      }
    }
    for (const [sid, name] of Object.entries(pendingRenames)) {
      if (name) {
        names[sid] = name;
      } else {
        const s = sessionById[sid];
        names[sid] = s?.slug ?? sid.slice(0, 8);
      }
    }
    return names;
  }, [snapshot, pendingRenames]);

  // Clear optimistic rename entries once the snapshot reflects the new name.
  useEffect(() => {
    if (!snapshot) return;
    if (Object.keys(pendingRenames).length === 0) return;
    const live: Record<string, string | undefined> = {};
    for (const room of snapshot.rooms) {
      for (const s of room.sessions) {
        live[s.sessionId] = s.proposedName;
      }
    }
    reconcilePendingRenames(live);
  }, [snapshot, pendingRenames, reconcilePendingRenames]);

  // Sync state → URL hash
  const suppressHashChange = useRef(false);
  useEffect(() => {
    let hash = '';
    if (view === 'logs') {
      hash = '#logs';
    } else if (selectedSessionId) {
      hash = `#session/${selectedSessionId}`;
      if (selectedSubagentId) hash += `/${selectedSubagentId}`;
    }
    const currentHash = window.location.hash;
    if (currentHash === hash) return;
    suppressHashChange.current = true;
    const url = hash || window.location.pathname + window.location.search;
    window.history.pushState(null, '', url);
    // Reset flag after microtask so it doesn't block real navigation
    queueMicrotask(() => { suppressHashChange.current = false; });
  }, [view, selectedSessionId, selectedSubagentId]);

  // Sync URL hash → state (for link navigation / back button)
  useEffect(() => {
    function onHashChange() {
      if (suppressHashChange.current) return;
      const h = window.location.hash;
      if (h.startsWith('#logs')) {
        setView('logs');
      } else if (h.startsWith('#session/')) {
        const m = h.match(/^#session\/([^/]+)(?:\/(.+))?/);
        if (m) {
          setView('office');
          setSelectedSessionId(m[1]);
          setSelectedSubagentId(m[2] || undefined);
        }
      } else {
        setView('office');
        setSelectedSessionId(null);
        setSelectedSubagentId(undefined);
      }
    }
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Keep ref in sync with the latest handler (runs synchronously during render)
  terminalHandlerRef.current = terminal.handleTerminalMessage;


  // Clear pendingSpawns once the live session lands in the snapshot (matched by
  // cwd + proposedName, with startedAt > pending.startedAt) or after 25s timeout.
  useEffect(() => {
    if (pendingSpawns.length === 0) return;
    const matched = new Set<string>();
    const now = Date.now();
    for (const p of pendingSpawns) {
      if (now - p.startedAt > 25_000) { matched.add(p.id); continue; }
      const room = snapshot?.rooms.find(r => r.cwd === p.cwd);
      if (!room) continue;
      const startedAfter = p.startedAt - 5_000;
      const hit = room.sessions.find(s =>
        s.proposedName === p.fullName && s.startedAt >= startedAfter
      );
      if (hit) matched.add(p.id);
    }
    if (matched.size > 0) {
      setPendingSpawns(prev => prev.filter(p => !matched.has(p.id)));
    }
  }, [snapshot, pendingSpawns]);

  // Fast session: select the spawned session once it lands. An embedded spawn is
  // already selected via onSpawned; a bridge/plain one (external terminal) only
  // shows up in the snapshot. Same cwd + proposedName + startedAt match as above.
  const [pendingSelect, setPendingSelect] = useState<{ cwd: string; name: string; startedAt: number } | null>(null);
  useEffect(() => {
    if (!pendingSelect || !snapshot) return;
    if (Date.now() - pendingSelect.startedAt > 25_000) { setPendingSelect(null); return; }
    const room = snapshot.rooms.find(r => r.cwd === pendingSelect.cwd);
    const hit = room?.sessions.find(s =>
      s.proposedName === pendingSelect.name && s.startedAt >= pendingSelect.startedAt - 5_000
    );
    if (!hit) return;
    setPendingSelect(null);
    if ((hit.overlordId ?? hit.sessionId) !== selectedSessionId) handleSelectSession(hit);
  }, [snapshot, pendingSelect, selectedSessionId]);

  // Tick every 2s while pendingSpawns non-empty so the timeout cleanup fires
  // even without snapshot changes.
  useEffect(() => {
    if (pendingSpawns.length === 0) return;
    const id = setInterval(() => {
      setPendingSpawns(prev => prev.filter(p => Date.now() - p.startedAt <= 25_000));
    }, 2000);
    return () => clearInterval(id);
  }, [pendingSpawns.length]);

  // Auto-select sessions in DetailPanel when this tab spawns one. Server pre-mints
  // the ovrId at spawn time, so `activePtySessionId` is always already an `ovr-XXX`
  // (or a legacy raw-/opencode- internal id for those provider paths). We only
  // Auto-select on spawn: activePtySessionId is always an ovrId (set via terminal:linked).
  // Boot-time replays never call onSpawned, so this only fires for user-initiated spawns.
  useEffect(() => {
    if (!activePtySessionId) return;
    const targetId = activePtySessionId;
    setActivePtySessionId(null);
    setSelectedSessionId(targetId);
    setSelectedSubagentId(undefined);
  }, [activePtySessionId]);

  useEffect(() => {
    const continued = (event: Event) => {
      const { sessionId } = (event as CustomEvent<{ sessionId: string }>).detail;
      setSelectedSessionId(sessionId);
      setSelectedSubagentId(undefined);
    };
    window.addEventListener(SESSION_CONTINUED_EVENT, continued);
    return () => window.removeEventListener(SESSION_CONTINUED_EVENT, continued);
  }, []);

  // Upgrade legacy Claude UUID hash → ovrId once snapshot arrives.
  // Runs once per UUID-style selectedSessionId; no-op if already an ovrId.
  useEffect(() => {
    if (!selectedSessionId || selectedSessionId.startsWith('ovr-')) return;
    if (!snapshot) return;
    // Clear dead pty-xxx selections (PTY exited and never linked to a real session)
    if (selectedSessionId.startsWith('pty-') && terminal.exitedSessions.has(selectedSessionId)) {
      const all = snapshot.rooms.flatMap(r => r.sessions);
      if (!all.some(s => s.overlordId === selectedSessionId || s.sessionId === selectedSessionId)) {
        setSelectedSessionId(null);
        return;
      }
    }
    if (selectedSessionId.startsWith('pty-')) return;
    const all = snapshot.rooms.flatMap(r => r.sessions);
    let sess = all.find(s => s.sessionId === selectedSessionId);
    if (!sess) {
      // The selected UUID is an ancestor in the /resume or /clear chain. Walk
      // forward through resumedFrom pointers to find the current live session.
      let cursor = selectedSessionId;
      for (let i = 0; i < 5; i++) {
        const next = all.find(s => s.resumedFrom === cursor);
        if (!next) break;
        sess = next;
        cursor = next.sessionId;
      }
    }
    if (sess?.overlordId) setSelectedSessionId(sess.overlordId);
  }, [selectedSessionId, snapshot, terminal.exitedSessions]);

  // Derive the live session from the current snapshot so activityFeed stays fresh.
  // selectedSessionId is now an ovrId (ovr-xxx) — match on overlordId first, fall back
  // to sessionId for pre-ovrId hashes or pending pty-xxx IDs.
  const selectedSession = useMemo<Session | null>(() => {
    if (selectedSessionId == null) return null;
    // Prefer live snapshot over archivedSession so a just-resumed session
    // replaces the archived placeholder the moment it appears.
    const all = snapshot?.rooms.flatMap(r => r.sessions) ?? [];
    const matches = all.filter(s => s.overlordId === selectedSessionId || s.sessionId === selectedSessionId);
    // Prefer an active session over closed ones (same lineage can have both after a resume).
    const live = matches.find(s => s.state !== 'closed')
      ?? [...matches].sort((a, b) => b.startedAt - a.startedAt)[0];
    if (live) return live;
    if (archivedSession && archivedSession.sessionId === selectedSessionId) {
      return archivedSession;
    }
    return null;
  }, [snapshot, selectedSessionId, archivedSession]);

  // Room of the open session — the detail panel shows its branch/PR badge.
  const selectedSessionRoom = useMemo<Room | null>(
    () => (selectedSession ? snapshot?.rooms.find(r => r.cwd === (selectedSession.roomCwd ?? selectedSession.cwd)) ?? null : null),
    [snapshot?.rooms, selectedSession],
  );

  const selectedRoom: Room | null =
    selectedRoomId != null
      ? (snapshot?.rooms.find(r => r.id === selectedRoomId) ?? null)
      : null;
  const selectedRoomCwd = selectedRoom?.cwd;
  const roomPendingSpawns = useMemo(
    () => pendingSpawns.filter(p => p.cwd === selectedRoomCwd),
    [pendingSpawns, selectedRoomCwd],
  );

  // ── Hands-free voice control ───────────────────────────────────────────────
  // Effective config is defaults < global settings < the open worker's override.
  const voiceCfg = useMemo(
    () => resolveVoiceConfig(snapshot?.settings?.voiceInput, selectedSession?.voiceOverride),
    [snapshot?.settings?.voiceInput, selectedSession?.voiceOverride],
  );

  // A language this Mac cannot recognize on-device goes through Chrome
  // (Settings → Voice → macFallback); the agent rebuilds on the engine change.
  const macOnDevice = useMacOnDevice(voiceCfg.lang, voiceCfg.provider === 'macos' && voiceCfg.macFallback);
  const voiceEngine = effectiveEngine(voiceCfg, macOnDevice);
  const voiceAgentCfg = useMemo(
    () => (voiceEngine === voiceCfg.provider ? voiceCfg : { ...voiceCfg, provider: voiceEngine }),
    [voiceCfg, voiceEngine],
  );
  const voiceLangs = useMemo(() => parseLanguages(voiceCfg.languages), [voiceCfg.languages]);
  /** The composer's language chip. A session with its own language keeps it
   *  there; otherwise the global language changes, as in Settings. */
  const handleVoiceLang = useCallback((code: string) => {
    const override = selectedSession?.voiceOverride;
    if (selectedSession && override?.lang) {
      void fetch(`/api/sessions/${selectedSession.sessionId}/voice-override`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ override: { ...override, lang: code } }),
      }).catch(e => console.warn('[voice-lang] override PUT error', e));
      return;
    }
    void fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voiceInput: { ...snapshot?.settings?.voiceInput, lang: code } }),
    }).catch(e => console.warn('[voice-lang] settings PATCH error', e));
  }, [selectedSession, snapshot?.settings?.voiceInput]);

  // Rebuilt on every snapshot tick, so it must return the previous reference
  // when nothing the voice agent cares about changed.
  const voiceWorkersRef = useRef<VoiceWorker[]>([]);
  const voiceWorkers = useMemo<VoiceWorker[]>(() => {
    const next: VoiceWorker[] = [];
    for (const room of snapshot?.rooms ?? []) {
      for (const sess of room.sessions) {
        const name = displayNames[sess.sessionId] ?? sess.proposedName ?? sess.slug ?? '';
        if (!name) continue;   // an unnamed worker cannot be addressed by voice
        next.push({ ovrId: sess.overlordId ?? sess.sessionId, name, state: sess.state });
      }
    }
    const prev = voiceWorkersRef.current;
    const unchanged = prev.length === next.length && prev.every((p, i) =>
      p.ovrId === next[i].ovrId && p.name === next[i].name && p.state === next[i].state);
    if (unchanged) return prev;
    voiceWorkersRef.current = next;
    return next;
  }, [snapshot, displayNames]);

  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);

  // Replies to voice prompts, read aloud. Needs `lastMessage`, which changes far
  // more often than the voice roster, so it is a separate list and stays a
  // stable empty array while the feature is off.
  const speakRepliesOn = voiceCfg.enabled && voiceCfg.speakReplies;
  const replyWorkersRef = useRef<ReplyWorker[]>([]);
  const replyWorkers = useMemo<ReplyWorker[]>(() => {
    if (!speakRepliesOn) return replyWorkersRef.current.length === 0 ? replyWorkersRef.current : (replyWorkersRef.current = []);
    const next: ReplyWorker[] = [];
    for (const room of snapshot?.rooms ?? []) {
      for (const sess of room.sessions) {
        const name = displayNames[sess.sessionId] ?? sess.proposedName ?? sess.slug ?? 'worker';
        next.push({ ovrId: sess.overlordId ?? sess.sessionId, name, state: sess.state, lastMessage: sess.lastMessage });
      }
    }
    const prev = replyWorkersRef.current;
    const unchanged = prev.length === next.length && prev.every((p, i) =>
      p.ovrId === next[i].ovrId && p.state === next[i].state && p.lastMessage === next[i].lastMessage && p.name === next[i].name);
    if (unchanged) return prev;
    replyWorkersRef.current = next;
    return next;
  }, [snapshot, displayNames, speakRepliesOn]);

  // The voice agent is created below and needs the speaker's markVoicePrompt;
  // the speaker needs the agent's state. Refs break the cycle.
  const yieldForReplyRef = useRef<() => boolean>(() => true);
  const resumeSessionRef = useRef<(resume: boolean) => void>(() => {});
  const beginVoiceRef = useRef<() => boolean>(() => false);
  const listenAfterReplyRef = useRef(voiceCfg.listenAfterReply);
  listenAfterReplyRef.current = voiceCfg.listenAfterReply;
  const replySpeaker = useReplySpeaker({
    cfg: voiceCfg,
    workers: replyWorkers,
    canSpeak: () => yieldForReplyRef.current(),
    onSpoken: (completed) => {
      // A stay-on session paused for the reading picks up again — unless the
      // reading was cut off (Esc), which ends it.
      resumeSessionRef.current(completed);
      if (completed && listenAfterReplyRef.current) beginVoiceRef.current();
    },
  });
  const { markVoicePrompt, stop: stopReply, speaking: replySpeaking } = replySpeaker;

  const [lastVoiceTarget, setLastVoiceTarget] = useState<string | null>(null);
  const handleVoiceDispatch = useCallback((dispatch: VoiceDispatch) => {
    if (dispatch.kind === 'refused') {
      setVoiceNotice(dispatch.candidates?.length
        ? `${dispatch.reason} ${dispatch.candidates.join(', ')}`
        : dispatch.reason);
      return;
    }

    if (dispatch.kind === 'prompt') {
      // When the target is the worker on screen, send through its composer so
      // the stop word is indistinguishable from pressing Enter — same echo,
      // same history, same draft handling. A worker addressed by name while a
      // different one is open has no composer mounted, so that falls back to a
      // direct inject. Either way the worker's own TUI buffers the text if it
      // is mid-turn, so `queue` only affects what the HUD says.
      if (dispatch.ovrId === selectedSessionId) {
        requestDictationSubmit(dispatch.ovrId, dispatch.text);
      } else {
        terminal.injectText(dispatch.ovrId, dispatch.text, dispatch.text.includes('@'));
      }
      markVoicePrompt(dispatch.ovrId);
      setLastVoiceTarget(dispatch.ovrId);
      setVoiceNotice(null);
      return;
    }

    switch (dispatch.verb) {
      case 'select':
      case 'open':
        if (dispatch.ovrId) {
          setSelectedSessionId(dispatch.ovrId);
          setSelectedSubagentId(undefined);
          setSelectionNonce(n => n + 1);
        }
        break;
      // Keystroke answers to a worker's own prompt — the case where reaching for
      // the keyboard is most annoying.
      case 'yes':
        if (selectedSessionId) terminal.sendInput(selectedSessionId, '\r');
        break;
      case 'no':
      case 'escape':
        if (selectedSessionId) terminal.sendInput(selectedSessionId, '\x1b');
        break;
      case 'stop':
      case 'interrupt':
        if (selectedSessionId) terminal.sendInput(selectedSessionId, '\x1b');
        break;
      default:
        setVoiceNotice(`"${dispatch.verb}" is not wired up yet`);
        return;
    }
    setVoiceNotice(null);
  }, [terminal, selectedSessionId, markVoicePrompt]);

  const voice = useVoiceAgent({
    cfg: voiceAgentCfg,
    workers: voiceWorkers,
    selectedOvrId: selectedSessionId,
    onDispatch: handleVoiceDispatch,
    onCue: voiceCfg.soundCues ? playCue : undefined,
    sendWs: sendMessage,
  });
  yieldForReplyRef.current = voice.yieldForReply;
  resumeSessionRef.current = voice.resumeSession;
  beginVoiceRef.current = voice.begin;

  // Stay-on: waiting for the reply is not idleness, so the follow-up idle
  // countdown is held while the worker that got the last message works.
  const lastVoiceTargetBusy = lastVoiceTarget !== null && voiceWorkers.some(w =>
    w.ovrId === lastVoiceTarget && (w.state === 'working' || w.state === 'thinking'));
  const { setIdleHold: setVoiceIdleHold } = voice;
  useEffect(() => { setVoiceIdleHold(lastVoiceTargetBusy); }, [lastVoiceTargetBusy, setVoiceIdleHold]);

  // Mirror what is being heard into the target worker's composer, so the text
  // is visible and editable before the stop word sends it.
  //
  // The target is sticky for the whole capture: a preview that briefly resolves
  // to something other than a prompt (a verb, a refusal) must not release the
  // composer mid-sentence.
  const dictationTargetRef = useRef<string | null>(null);
  useEffect(() => {
    const listening = voice.state === 'listening';
    const target = listening
      ? (voice.preview?.kind === 'prompt' ? voice.preview.ovrId : dictationTargetRef.current)
      : null;
    if (target) {
      dictationTargetRef.current = target;
      setDictation(target, voice.captured);
      return;
    }
    // Left the utterance (sent, cancelled or timed out) — release the composer
    // but keep its text. A send already cleared it; anything else is the
    // user's to keep, edit or send by hand.
    dictationTargetRef.current = null;
    setDictation(null, '');
  }, [voice.state, voice.captured, voice.preview]);

  // Sessions waiting for you: their count in the tab title, Alt+N opens the
  // next one (questions/permission first, longest-waiting first). No popups.
  const waiting = useWaitingSessions(snapshot);
  useEffect(() => {
    document.title = waiting.length > 0 ? `(${waiting.length}) Overlord` : 'Overlord';
  }, [waiting.length]);
  const waitingRef = useRef(waiting);
  waitingRef.current = waiting;
  const selectedIdRef = useRef(selectedSessionId);
  selectedIdRef.current = selectedSessionId;
  const selectSessionRef = useRef<(s: Session) => void>(() => {});
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      // `code`: Option+N types a dead key on macOS, so `key` is not "n".
      if (!(e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === 'KeyN')) return;
      const next = nextWaiting(waitingRef.current, selectedIdRef.current);
      if (!next) return;
      e.preventDefault();
      selectSessionRef.current(next);
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // Alt+V switches the mic on / off (never sends), Enter sends a push capture, Esc abandons, Alt+M mutes.
  // Matched on `code`: on macOS Option+V types "√" and Option+M "µ", so `key`
  // never reads "v"/"m". Capture phase, so Enter and Esc during dictation reach
  // the agent before the composer sends its mirrored draft or a panel closes.
  const voiceListening = voice.state === 'listening';
  const voiceManual = voice.manual;
  const { toggleCapture: agentToggleCapture, toggleMute: toggleVoiceMute, discard: discardVoice, commit: commitVoice } = voice;
  // Starting to talk always silences a reply being read out.
  const toggleCapture = useCallback(() => { stopReply(); agentToggleCapture(); }, [stopReply, agentToggleCapture]);
  useEffect(() => {
    if (!voiceCfg.enabled) return;
    function onKey(e: KeyboardEvent) {
      const plainAlt = e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;
      if (plainAlt && e.code === 'KeyV') {
        e.preventDefault();
        toggleCapture();
      } else if (plainAlt && e.code === 'KeyM') {
        e.preventDefault();
        toggleVoiceMute();
      } else if (replySpeaking && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        stopReply();
      } else if (voiceListening && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        discardVoice();
      } else if (voiceListening && voiceManual && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        commitVoice();
      }
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [voiceCfg.enabled, voiceListening, voiceManual, toggleCapture, toggleVoiceMute, discardVoice, commitVoice, replySpeaking, stopReply]);

  // The composer mic button stays visible in every state, so it is always
  // discoverable; when the mic cannot start, clicking it fixes the cause.
  const voiceMic: 'ready' | 'live' | 'muted' | 'blocked' = voice.permission === 'denied' ? 'blocked'
    : voice.muted ? 'muted'
    : voice.state === 'listening' ? 'live'
    : 'ready';
  // While dictating into the open session, its send arrow commits the capture,
  // so the last words are included, exactly like Enter.
  const voiceSendsHere = voiceListening && voice.preview?.kind === 'prompt' && voice.preview.ovrId === selectedSessionId;
  const { requestPermission: requestMic } = voice;
  const handleMicButton = useCallback(() => {
    if (voiceMic === 'blocked') requestMic();
    else if (voiceMic === 'muted') toggleVoiceMute();
    else toggleCapture();
  }, [voiceMic, requestMic, toggleVoiceMute, toggleCapture]);

  const stayOnAfterSend = voiceCfg.stayOnAfterSend;
  const toggleStayOn = useCallback(() => {
    // The server merges voiceInput, so a single-field patch is safe.
    void fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voiceInput: { stayOnAfterSend: !stayOnAfterSend } }),
    });
  }, [stayOnAfterSend]);

  const [settingsPage, setSettingsPage] = useState<PageId | undefined>(undefined);
  const openVoiceSettings = useCallback(() => {
    setSettingsPage('general.voice');
    setShowSettings(true);
  }, []);

  // Memoized so the memo'd Office does not re-render for unrelated voice ticks.
  const voiceChip = useMemo(() => voiceCfg.enabled && voice.supported ? (
    <VoiceStatusChip
      state={voice.state}
      muted={voice.muted}
      permission={voice.permission}
      error={voice.error}
      cfg={voiceCfg}
      speaking={replySpeaking}
      onStopSpeaking={stopReply}
      onToggleCapture={toggleCapture}
      onToggleMute={voice.toggleMute}
      onRequestPermission={voice.requestPermission}
      onOpenSettings={openVoiceSettings}
      onToggleStayOn={toggleStayOn}
    />
  ) : null, [voiceCfg, voice.supported, voice.state, voice.muted, voice.permission, voice.error,
    toggleCapture, voice.toggleMute, voice.requestPermission, openVoiceSettings, replySpeaking, stopReply, toggleStayOn]);

  // Clear a refusal notice a few seconds after it lands.
  useEffect(() => {
    if (!voiceNotice) return;
    const id = setTimeout(() => setVoiceNotice(null), 4000);
    return () => clearTimeout(id);
  }, [voiceNotice]);

  selectSessionRef.current = (s: Session) => handleSelectSession(s);
  function handleSelectSession(session: Session, subagentId?: string, timestamp?: string, query?: string) {
    // Use ovrId as the stable session key; fall back to sessionId for sessions without one
    const id = session.overlordId ?? session.sessionId;
    setSelectedSessionId(id);
    setSelectedSubagentId(subagentId);
    setScrollTarget(timestamp ? { sessionId: id, timestamp, query } : null);
    setSelectionNonce(n => n + 1);
  }

  // The panel shows a session or a room. Opening a room closes the session view;
  // clicking the shown room again closes it.
  function handleRoomClick(roomId: string) {
    if (selectedRoomId === roomId && !selectedSessionId) {
      setSelectedRoomId(null);
      return;
    }
    handleOpenRoom(roomId);
  }

  function handleOpenRoom(roomId: string) {
    handleClose();
    setSelectedRoomId(roomId);
  }

  // Breadcrumb navigation from the detail panel header. Resolve cwd → room, scroll
  // it into view on the left; `open` also opens the room detail panel.
  function handleNavigateRoom(cwd: string, open: boolean) {
    const room = snapshot?.rooms.find(r => r.cwd === cwd);
    if (!room) return;
    // Scrolling to a collapsed room shows only its header — expand it first.
    expandRoom(room.id);
    const el = document.querySelector(`[data-room-id="${CSS.escape(room.id)}"]`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    if (open) handleOpenRoom(room.id);
  }

  // Folder button / "Show in Files": open the room panel (RoomPanel picks the tab).
  const openRoomRef = useRef(handleOpenRoom);
  openRoomRef.current = handleOpenRoom;
  useEffect(() => {
    const onOpen = (ev: Event) => {
      const roomId = (ev as CustomEvent<{ roomId: string }>).detail?.roomId;
      if (roomId) openRoomRef.current(roomId);
    };
    window.addEventListener(OPEN_ROOM_TAB_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_ROOM_TAB_EVENT, onOpen);
  }, []);

  function handleRoomDetailClose() {
    setSelectedRoomId(null);
  }

  // Closing a session falls back to its room's details instead of an empty panel.
  function handleClose() {
    if (selectedSessionRoom) setSelectedRoomId(selectedSessionRoom.id);
    setSelectedSessionId(null);
    setSelectedSubagentId(undefined);
    setArchivedSession(null);
  }

  function handleSpawnSession(cwd: string) {
    // Show the name input first — spawn happens on commit
    setSpawnCwd(cwd);
    setPendingSpawnName('');
  }

  function addPendingSpawn(cwd: string, fullName: string) {
    const id = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setPendingSpawns(prev => [...prev, { id, cwd, fullName, startedAt: Date.now() }]);
  }

  function handleSpawnCommit(name: string | null) {
    if (name !== null && spawnCwd) {
      const trimmed = name.trim();
      terminal.spawnSession(spawnCwd, 80, 24, trimmed || undefined);
      if (trimmed) addPendingSpawn(spawnCwd, trimmed);
    }
    setSpawnCwd(null);
    setPendingSpawnName('');
  }

  function handleNewTerminalSession(cwd: string, mode: TerminalSpawnMode = 'bridge') {
    setTerminalSpawnCwd(cwd);
    setTerminalSpawnMode(mode);
  }

  function handleTerminalSpawnCommit(name: string | null) {
    if (name !== null && terminalSpawnCwd) {
      terminal.openNewTerminal(terminalSpawnCwd, name || undefined, terminalSpawnMode);
    }
    setTerminalSpawnCwd(null);
  }

  function handleNewFolderSpawn(cwd: string, name: string, mode: TerminalSpawnMode, provider: SessionProvider = 'claude', group?: string, model?: string) {
    setShowDirectoryPicker(false);
    // A provider whose CLI is missing would spawn nothing: say so, offer the
    // install, and keep this spawn to start once it succeeds.
    if (mode !== 'raw' && mode !== 'note' && provider !== 'claude' && isProviderMissing(provider)) {
      showProviderMissing({ provider, pending: { cwd, name, mode, provider, group } });
      return;
    }
    if (mode === 'embedded') {
      const autoTitle = getAutoTitle();
      terminal.spawnSession(cwd, 80, 24, name || undefined, provider, group, autoTitle.enabled ? autoTitle.words : undefined, model);
      if (name) addPendingSpawn(cwd, name);
    } else if (mode === 'raw') {
      terminal.spawnRawShell(cwd, 80, 24, name || undefined, group);
      if (name) addPendingSpawn(cwd, name);
    } else if (mode === 'note') {
      void createNote(cwd, name);
    } else {
      terminal.openNewTerminal(cwd, name || undefined, mode, provider, model);
    }
  }

  // Header "Fast session": the room's quick spawn, then switch the panel to it.
  async function handleFastSession(
    room: Room,
    group = selectedSession && room.sessions.includes(selectedSession) ? selectedSession.group : undefined,
  ) {
    const { prefix, mode, provider } = await resolveQuickSpawn(room.cwd);
    const name = prefix + pickSessionName(room, displayNames);
    setPendingSelect({ cwd: room.cwd, name, startedAt: Date.now() });
    handleNewFolderSpawn(room.cwd, name, mode, provider, group);
  }

  async function createNote(cwd: string, name: string) {
    try {
      const res = await fetch('/api/notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd, name: name || undefined }),
      });
      if (!res.ok) { console.error('note create failed', await res.text()); return; }
      const { sessionId } = await res.json() as { sessionId: string };
      setSelectedSessionId(sessionId);
      setSelectedSubagentId(undefined);
      setSelectionNonce(n => n + 1);
    } catch (err) {
      console.error('note create failed', err);
    }
  }

  function handleDeleteSession(sessionId: string) {
    sendMessage({ type: 'session:delete', sessionId });
  }

  /** A session in the snapshot by sessionId or overlordId. */
  function findSnapshotSession(id: string): Session | undefined {
    for (const room of snapshot?.rooms ?? []) {
      const s = room.sessions.find(x => x.sessionId === id || x.overlordId === id);
      if (s) return s;
    }
    return undefined;
  }

  function handleCloseSession(sessionId: string) {
    const s = findSnapshotSession(sessionId);
    requestStop(s, { sessionId, name: s?.proposedName, action: 'close', now: () => sendMessage({ type: 'session:close', sessionId }) });
  }

  function handleCloneSession(sessionId: string) {
    sendMessage({ type: 'session:clone', sessionId, cols: 120, rows: 30 });
  }

  async function handleResumeArchived(sessionId: string, cwd: string) {
    try {
      const res = await fetch(`/api/archive/${sessionId}/unarchive`, { method: 'POST' });
      if (!res.ok) { console.error('unarchive failed', await res.text()); return; }
      // Keep the archived placeholder visible (with isArchived cleared) until the
      // live session reappears in snapshot; otherwise the DetailPanel goes blank
      // during the spawn gap and nothing is clickable.
      setArchivedSession(prev => prev && prev.sessionId === sessionId ? { ...prev, isArchived: false, state: 'closed' } : prev);
      window.dispatchEvent(new CustomEvent('archive:changed', { detail: {} }));
      terminal.resumeSession(sessionId, cwd);
    } catch (err) {
      console.error('unarchive error', err);
    }
  }

  async function handleDeleteArchived(sessionId: string) {
    try {
      const res = await fetch(`/api/archive/${sessionId}`, { method: 'DELETE' });
      if (!res.ok) { console.error('delete archive failed', await res.text()); return; }
      setArchivedSession(prev => prev && prev.sessionId === sessionId ? null : prev);
      window.dispatchEvent(new CustomEvent('archive:changed', { detail: {} }));
      // Called from two places: the archived detail panel and the per-entry delete
      // in a room's archive list. Only tear the panel down when it is showing the
      // session we just deleted — otherwise deleting a list entry would close an
      // unrelated open session.
      if (selectedSessionId === sessionId) handleClose();
    } catch (err) {
      console.error('delete archive error', err);
    }
  }

  async function handleCloneArchived(sessionId: string, _cwd: string) {
    try {
      const res = await fetch(`/api/archive/${sessionId}/clone-prepare`, { method: 'POST' });
      if (!res.ok) { console.error('clone-prepare failed', await res.text()); return; }
      sendMessage({ type: 'session:clone', sessionId, cols: 120, rows: 30 });
    } catch (err) {
      console.error('clone-prepare error', err);
    }
  }

  function handleArchiveSession(sessionId: string) {
    const s = findSnapshotSession(sessionId);
    requestStop(s, { sessionId, name: s?.proposedName, action: 'archive', now: () => { fetch(`/api/archive/${sessionId}`, { method: 'POST' }).catch(console.error); } });
  }

  // Row menu of the room list. Like the panel's own menu, archiving or deleting
  // the open session closes its panel; any other session leaves the panel alone.
  function closePanelIfOpen(sessionId: string) {
    const s = findSnapshotSession(sessionId);
    if (selectedSessionId && (selectedSessionId === sessionId || selectedSessionId === s?.overlordId)) handleClose();
  }
  function handleListArchive(sessionId: string) {
    const busy = isBusy(findSnapshotSession(sessionId)?.state);
    handleArchiveSession(sessionId);
    if (!busy) closePanelIfOpen(sessionId); // busy: the dialog decides when it stops
  }
  function handleListDelete(sessionId: string) {
    handleDeleteSession(sessionId);
    closePanelIfOpen(sessionId);
  }

  function buildArchivedSession(entry: ArchiveEntry, activityFeed: Session['activityFeed']): Session {
    return {
      sessionId: entry.sessionId,
      overlordId: entry.sessionId,
      provider: entry.provider,
      proposedName: entry.name,
      pid: entry.pid,
      startedAt: entry.startedAt ?? 0,
      cwd: entry.cwd,
      state: 'closed',
      lastActivity: entry.lastActivity ?? entry.archivedAt,
      lastMessage: entry.lastMessage,
      activityFeed,
      color: entry.color ?? 'hsl(30, 75%, 55%)',
      subagents: [],
      model: entry.model,
      sessionType: entry.sessionType,
      intent: entry.intent,
      isArchived: true,
      archivedAt: entry.archivedAt,
      archivedGitBranch: entry.gitBranch,
      archivedPullRequest: entry.pullRequest,
    };
  }

  async function handleOpenArchive(entry: ArchiveEntry) {
    // A note has no transcript to browse — opening it restores it to the room.
    if (entry.sessionType === 'note') {
      try {
        const res = await fetch(`/api/archive/${entry.sessionId}/unarchive`, { method: 'POST' });
        if (!res.ok) { console.error('unarchive failed', await res.text()); return; }
        window.dispatchEvent(new CustomEvent('archive:changed', { detail: {} }));
        setSelectedSessionId(entry.sessionId);
        setSelectedSubagentId(undefined);
        setSelectionNonce(n => n + 1);
      } catch (err) {
        console.error('unarchive error', err);
      }
      return;
    }
    setSelectedSessionId(entry.sessionId);
    setSelectedSubagentId(undefined);
    // Show placeholder immediately so DetailPanel renders
    setArchivedSession(buildArchivedSession(entry, []));
    try {
      const res = await fetch(`/api/archive/${entry.sessionId}/transcript`);
      if (res.ok) {
        const body = await res.json() as { activityFeed?: Session['activityFeed'] };
        setArchivedSession(buildArchivedSession(entry, body.activityFeed ?? []));
      }
    } catch { /* ignore */ }
  }

  if (view === 'logs') {
    return <LogsPage onBack={() => setView('office')} />;
  }

  // Session context column (ticket, PR, plan, pins) — the same element for
  // agent, shell and note sessions.
  const sessionContext = selectedSession ? (
    <SessionContextPanel
      key={selectedSession.overlordId ?? selectedSession.sessionId}
      session={selectedSession} room={selectedSessionRoom ?? null}
      name={displayNames[selectedSession.sessionId]}
      jiraBaseUrl={snapshot?.settings?.jiraBaseUrl}
    />
  ) : null;

  return (
    <>
      <ProviderNotices
        onInstall={terminal.installProvider}
        onSpawn={(p: PendingSpawn) => handleNewFolderSpawn(p.cwd, p.name, p.mode, p.provider, p.group)}
        fallbackCwd={selectedSession?.cwd}
      />
      {voiceCfg.enabled && (voice.state === 'listening' || voiceNotice) && (
        <VoicePill voice={voice} notice={voiceNotice} />
      )}
      <Office
        snapshot={snapshot}
        archiveCounts={archiveCounts}
        connected={connected}
        connecting={connecting}
        onSelectSession={handleSelectSession}
        customNames={displayNames}
        onSpawnSession={handleSpawnSession}
        onSpawnDirect={handleNewFolderSpawn}
        onFastSession={handleFastSession}
        onNewTerminalSession={handleNewTerminalSession}
        onLogsClick={() => setView('logs')}
        onSettingsClick={() => { setSettingsPage(undefined); setShowSettings(true); }}
        headerExtra={voiceChip}
        onStatsClick={() => setShowStats(true)}
        onOpenAdvancedSearch={(initialQuery) => { setAdvancedSearchInitialQuery(initialQuery ?? ''); setShowAdvancedSearch(true); }}

        selectedSessionId={selectedSessionId}
        selectionNonce={selectionNonce}
        rightOffset={dock === 'right' && ROOM_GRID_ENABLED ? panelWidth : 0}
        topOffset={dock === 'bottom' ? panelHeight : 0}
        onRoomClick={handleRoomClick}
        onOpenRoom={handleOpenRoom}
        selectedRoomId={selectedRoomId}
        spawnCwd={spawnCwd}
        onSpawnNameChange={setPendingSpawnName}
        onSpawnCommit={handleSpawnCommit}
        terminalSpawnCwd={terminalSpawnCwd}
        onTerminalSpawnCommit={handleTerminalSpawnCommit}
        onDeleteSession={handleDeleteSession}
        onCloneSession={handleCloneSession}
        onCloseSession={handleCloseSession}
        onArchiveSession={handleArchiveSession}
        onOpenArchive={handleOpenArchive}
        onDeleteArchive={handleDeleteArchived}
        onRenameSession={rename}
        sessionActions={{
          onClose: handleCloseSession,
          onArchive: handleListArchive,
          onDelete: handleListDelete,
          onClone: handleCloneSession,
          onResume: terminal.resumeSession,
        }}
        isPtySession={terminal.isPtySession}
        pendingSpawns={pendingSpawns}
        platform={snapshot?.platform ?? 'darwin'}
        onOpenDirectoryPicker={(kind = 'session', cwd, group) => {
          setSpawnKind(kind);
          setDirPickerCwd(cwd ?? null);
          setDirPickerGroup(group ?? null);
          const usedNames = new Set(
            (snapshot?.rooms.flatMap(r => r.sessions.map(s => s.proposedName)).filter(Boolean) ?? []) as string[]
          );
          const available = SESSION_NAMES.filter(n => !usedNames.has(n));
          const name = available.length > 0
            ? available[Math.floor(Math.random() * available.length)]
            : 'Session';
          setDirPickerSuggestedName(kind === 'note' ? 'Note' : kind === 'raw' ? 'Shell' : name);
          setShowDirectoryPicker(true);
        }}
      />
      {showStats && <StatsModal onClose={() => setShowStats(false)} />}
      <StopWhileWorkingDialog />
      {showSettings && snapshot?.settings && (
        <SettingsModal
          settings={snapshot.settings}
          onUpdate={(partial: Partial<GlobalSettings>) => {
            void fetch('/api/settings', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(partial),
            });
          }}
          onClose={() => setShowSettings(false)}
          initialPage={settingsPage}
        />
      )}
      {showAdvancedSearch && (
        <AdvancedSearchPopup
          initialQuery={advancedSearchInitialQuery}
          snapshot={snapshot}
          customNames={displayNames}
          onSelectSession={(session, timestamp, query) => handleSelectSession(session, undefined, timestamp, query)}
          onOpenArchive={(entry) => { void handleOpenArchive(entry); }}
          onClose={() => setShowAdvancedSearch(false)}
        />
      )}
      <SpawnDialog
        open={showDirectoryPicker}
        kind={spawnKind}
        onClose={() => setShowDirectoryPicker(false)}
        onSpawn={(cwd, name, mode, provider, _prefix, model) => handleNewFolderSpawn(cwd, name, mode, provider, dirPickerGroup ?? undefined, model)}
        fixedCwd={dirPickerCwd ?? undefined}
        defaultPath={selectedSessionRoom?.cwd ?? selectedRoom?.cwd ?? snapshot?.rooms[0]?.cwd}
        suggestedName={dirPickerSuggestedName}
        bridgePath={snapshot?.bridgePath}
      />
      {(selectedSession?.sessionType === 'note' || (selectedSessionId?.startsWith('note-') && !selectedSession)) ? (
        <NotePanel
          key={selectedSessionId ?? selectedSession?.sessionId}
          sessionId={selectedSessionId ?? selectedSession?.sessionId ?? ''}
          session={selectedSession ?? undefined}
          room={selectedSessionRoom ?? undefined}
          onNavigateRoom={handleNavigateRoom}
          customName={displayNames[selectedSession?.sessionId ?? '']}
          onRename={rename}
          onDelete={(sessionId) => {
            handleDeleteSession(sessionId);
            handleClose();
          }}
          onCloseNote={handleCloseSession}
          contextPanel={sessionContext}
          onArchive={(sessionId) => {
            handleArchiveSession(sessionId);
            handleClose();
          }}
          onClose={handleClose}
          dock={dock}
          panelSize={panelSize}
          onPanelSizeChange={setPanelSize}
        />
      ) : (selectedSession?.sessionType === 'raw' || (selectedSessionId?.startsWith('raw-') && !selectedSession)) ? (
        <PtyTerminalPanel
          sessionId={selectedSessionId ?? selectedSession?.sessionId ?? ''}
          session={selectedSession ?? undefined}
          room={selectedSessionRoom ?? undefined}
          onNavigateRoom={handleNavigateRoom}
          onCloseShell={handleCloseSession}
          onClose={handleClose}
          customName={displayNames[selectedSession?.sessionId ?? '']}
          isExited={terminal.exitedSessions.has(selectedSessionId ?? '')}
          sendInput={terminal.sendInput}
          resizePty={terminal.resizePty}
          registerOutputHandler={terminal.registerOutputHandler}
          onKill={(sessionId) => {
            handleDeleteSession(selectedSession?.sessionId ?? sessionId);
            handleClose();
          }}
          onRestart={(sessionId) => terminal.restartShell(sessionId)}
          contextPanel={sessionContext}
          onRename={rename}
          dock={dock}
          panelSize={panelSize}
          onPanelSizeChange={setPanelSize}
        />
      ) : !selectedSessionId && selectedRoom ? (
        <RoomPanel
          key={selectedRoom.id}
          room={selectedRoom}
          archivedCount={archiveCounts[selectedRoom.id]}
          customNames={displayNames}
          onClose={handleRoomDetailClose}
          dock={dock}
          panelSize={panelSize}
          onPanelSizeChange={setPanelSize}
          roomView={
            <RoomCard
              room={selectedRoom}
              onSelectSession={handleSelectSession}
              customNames={displayNames}
              onSpawnSession={handleSpawnSession}
              onSpawnDirect={handleNewFolderSpawn}
              onNewTerminalSession={handleNewTerminalSession}
              selectedSessionId={selectedSessionId}
              isSpawning={spawnCwd === selectedRoom.cwd}
              onSpawnNameChange={setPendingSpawnName}
              onSpawnCommit={handleSpawnCommit}
              terminalSpawnCwd={terminalSpawnCwd}
              onTerminalSpawnCommit={handleTerminalSpawnCommit}
              onDeleteSession={handleDeleteSession}
              onCloseSession={handleCloseSession}
              onArchiveSession={handleArchiveSession}
              onOpenArchive={handleOpenArchive}
              onDeleteArchive={handleDeleteArchived}
              onRenameSession={rename}
              onCloneSession={handleCloneSession}
              isPtySession={terminal.isPtySession}
              pendingSpawns={roomPendingSpawns}
              platform={snapshot?.platform ?? 'darwin'}
              bare
            />
          }
        />
      ) : <DetailPanel
        selectedSession={selectedSession}
        contextPanel={sessionContext}
        selectedSessionId={selectedSessionId}
        selectedSubagentId={selectedSubagentId}
        showStickyUserMessage={snapshot?.settings?.showStickyUserMessage !== false}
        voiceInput={snapshot?.settings?.voiceInput}
        onVoiceToggle={voiceCfg.enabled && voice.supported ? handleMicButton : undefined}
        onVoiceSend={voiceSendsHere ? commitVoice : undefined}
        voiceMic={voiceMic}
        voiceLang={voiceCfg.lang}
        voiceLangs={voiceLangs}
        voiceLangIsSession={!!selectedSession?.voiceOverride?.lang}
        voiceLangViaChrome={voiceEngine !== voiceCfg.provider}
        onVoiceLangChange={handleVoiceLang}
        customName={displayNames[selectedSession?.sessionId ?? '']}
        room={selectedSessionRoom}
        onRename={rename}
        onClose={handleClose}
        connected={connected}
        isPtySession={terminal.isPtySession}
        isBridgeSession={isBridgeSession}
        pty={{
          sendInput: terminal.sendInput,
          injectText: terminal.injectText,
          resizePty: terminal.resizePty,
          registerOutputHandler: terminal.registerOutputHandler,
          exitedSessions: terminal.exitedSessions,
          getError: terminal.getError,
        }}
        actions={{
          onDeleteSession: handleDeleteSession,
          onResumeSession: (sessionId, cwd) => {
            if (archivedSession && archivedSession.sessionId === sessionId) {
              void handleResumeArchived(sessionId, cwd);
            } else {
              terminal.resumeSession(sessionId, cwd);
            }
          },
          onResumeArchived: handleResumeArchived,
          onCloneArchived: handleCloneArchived,
          onCloneSession: handleCloneSession,
          onCloseSession: handleCloseSession,
          onArchiveSession: handleArchiveSession,
          onDeleteArchived: handleDeleteArchived,
          onOpenInTerminal: (sessionId, cwd) => terminal.openInTerminal(sessionId, cwd),
          onOpenBridged: (sessionId, cwd) => terminal.openBridgedTerminal(sessionId, cwd),
          onFocusBridge: (sessionId) => sendMessage({ type: 'terminal:focus', sessionId }),
          onFastSession: handleFastSession,
        }}

        dock={dock}
        panelSize={panelSize}
        onPanelSizeChange={setPanelSize}
        siblingActiveSessions={
          selectedSession && selectedSession.state === 'closed'
            ? (snapshot?.rooms
                .find(r => r.cwd === (selectedSession.roomCwd ?? selectedSession.cwd))
                ?.sessions.filter(s => s.resumedFrom === selectedSession.sessionId)
                .sort((a, b) => b.startedAt - a.startedAt) ?? [])
            : []
        }
        onSelectSession={(s, subagentId, timestamp, query) => handleSelectSession(s, subagentId, timestamp, query)}
        customNames={displayNames}
        bridgePath={snapshot?.bridgePath}
        platform={snapshot?.platform ?? 'darwin'}
        scrollTarget={scrollTarget && (scrollTarget.sessionId === selectedSession?.overlordId || scrollTarget.sessionId === selectedSession?.sessionId) ? scrollTarget.timestamp : undefined}
        scrollQuery={scrollTarget && (scrollTarget.sessionId === selectedSession?.overlordId || scrollTarget.sessionId === selectedSession?.sessionId) ? scrollTarget.query : undefined}
        onScrollTargetConsumed={() => setScrollTarget(null)}
        onNavigateRoom={handleNavigateRoom}
      />}
    </>
  );
}
