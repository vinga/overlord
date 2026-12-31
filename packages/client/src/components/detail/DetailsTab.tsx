import React, { useState } from 'react';
import type { Session } from '../../types';
import { getLaunchInfo } from '../../types';
import { VoiceOverrideBadge } from '../VoiceOverrideBadge';
import styles from '../DetailPanel.module.css';
import { SkillChips } from '../SkillChips';
import { JiraChips } from '../JiraChips';
import { PrChips } from '../PrChips';
import { ScheduledWakeupsStats } from '../ScheduledWakeupsStats';
import { assistantDisplayName, assistantPillClass, formatModel, getContextWindow } from './markdown';
import { MetaRefreshButton, formatDuration, formatRelativeTime, formatStartedAt } from './statusParts';
import type { VoiceInputConfig } from '../../lib/voiceConfig';

/** The Details tab: session facts, how to connect, resume/attach actions. */
export function DetailsTab({ selectedSession, isPty, voiceInput, platform, onFocusBridge, customNames, contextPanel, jiraBaseUrl, onRename, setShowSkillPicker, setSkillPickerInitial, bridgePath, onResumeSession, onOpenInTerminal, onOpenBridged, resuming, setResuming, currentDisplayName }: {
  selectedSession: Session;
  isPty: boolean;
  voiceInput?: Partial<VoiceInputConfig>;
  platform?: string;
  onFocusBridge?: ((sessionId: string) => void);
  customNames?: Record<string, string>;
  contextPanel?: React.ReactNode;
  jiraBaseUrl?: string;
  onRename: (sessionId: string, name: string) => void;
  setShowSkillPicker: (open: boolean) => void;
  setSkillPickerInitial: (name: string | null) => void;
  bridgePath?: string;
  onResumeSession?: ((sessionId: string, cwd: string) => void);
  onOpenInTerminal?: ((sessionId: string, cwd: string) => void);
  onOpenBridged?: ((sessionId: string, cwd: string) => void);
  resuming: boolean;
  currentDisplayName: string;
  setResuming: (resuming: boolean) => void;
}) {
  const [copyIdConfirm, setCopyIdConfirm] = useState(false);
  const [killing, setKilling] = useState(false);
  const [openingTerminal, setOpeningTerminal] = useState(false);
  const [openingBridged, setOpeningBridged] = useState(false);
  const [connectMode, setConnectMode] = useState<'overlord' | 'terminal' | 'bridged'>('overlord');
  return (
    <div className={styles.scrollArea}>
      {/* Cards in a grid. With the context column shown, what it already
          has (assistant, model, tickets, PRs) is left out here. */}
      <div className={styles.detailsGrid}>
        <section className={styles.detailsCard}>
          <h4 className={styles.detailsCardTitle}>Runtime</h4>
        {!selectedSession.isArchived && (
          <div className={styles.detailsBadges}>
            {voiceInput?.enabled && (
              <VoiceOverrideBadge
                sessionId={selectedSession.sessionId}
                global={voiceInput}
                override={selectedSession.voiceOverride}
              />
            )}
            {selectedSession.permissionMode && (() => {
              const mode = selectedSession.permissionMode;
              const known = mode === 'bypassPermissions' || mode === 'acceptEdits' || mode === 'plan' || mode === 'default';
              const label =
                mode === 'bypassPermissions' ? 'bypass' :
                mode === 'acceptEdits' ? 'accept-edits' :
                mode === 'plan' ? 'plan' :
                mode === 'default' ? 'ask' :
                mode;
              const tooltip =
                mode === 'bypassPermissions' ? 'Bypass all permissions — click to change' :
                mode === 'acceptEdits' ? 'Auto-accept edits — click to change' :
                mode === 'plan' ? 'Plan mode only — click to change' :
                mode === 'default' ? 'Ask for permissions (default) — click to change' :
                `Mode: ${mode} — click to change`;
              return (
                <button
                  type="button"
                  className={`${styles.permissionModeBadge} ${styles.permissionModeBadgeClickable}`}
                  data-mode={known ? mode : 'custom'}
                  data-tooltip={tooltip}
                  onMouseDown={(e) => { e.preventDefault(); }}
                  onClick={async (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    e.currentTarget.blur();
                    try {
                      await fetch(`/api/sessions/${selectedSession.sessionId}/cycle-permission-mode`, {
                        method: 'POST',
                      });
                    } catch { /* ignore */ }
                  }}
                >
                  {label}
                </button>
              );
            })()}
          </div>
        )}
        {(() => {
          const launch = getLaunchInfo(selectedSession, isPty);
          return (
            <div className={styles.field}>
              <span className={styles.fieldLabel}>Launched from</span>
              {launch.category === 'pty' ? (
                <span className={styles.fieldValue}>Overlord</span>
              ) : selectedSession.bridgeTty && platform === 'darwin' && onFocusBridge ? (
                <button
                  className={`${styles.launchBadge} ${styles.launchBadgeFocusable}`}
                  data-category={launch.category}
                  data-tooltip="Click to bring terminal window to front"
                  onClick={() => onFocusBridge(selectedSession.sessionId)}
                >
                  {launch.name} ↗
                </button>
              ) : (
                <span className={styles.fieldValue}>{launch.name}</span>
              )}
            </div>
          );
        })()}
        {selectedSession.provider && (
          <div className={styles.field}>
            <span className={styles.fieldLabel}>Assistant</span>
            <span
              className={`${styles.assistantPill} ${assistantPillClass(selectedSession.provider, styles)}`}
            >
              {assistantDisplayName(selectedSession.provider)}
            </span>
          </div>
        )}
        {(!selectedSession.provider || selectedSession.provider === 'claude') && (
          <div className={styles.field}>
            <span className={styles.fieldLabel}>Claude billing</span>
            <span className={styles.fieldValue}>
              {selectedSession.claudeAuthMode === 'api' ? 'API (pay-as-you-go)' : selectedSession.claudeAuthMode === 'subscription' ? 'Subscription' : 'Not recorded'}
            </span>
          </div>
        )}
        {selectedSession.model && (
          <div className={styles.field}>
            <span className={styles.fieldLabel}>Model</span>
            <span className={styles.fieldValue}>{formatModel(selectedSession.model)}</span>
          </div>
        )}
        {selectedSession.inputTokens !== undefined && (() => {
          const contextWindow = selectedSession.contextWindow ?? getContextWindow(selectedSession.model, selectedSession.inputTokens);
          const pct = Math.min(100, (selectedSession.inputTokens / contextWindow) * 100);
          const usedK = (selectedSession.inputTokens / 1000).toFixed(0);
          const totalK = (contextWindow / 1000).toFixed(0);
          const barColor = selectedSession.color;
          const compactCount = selectedSession.compactCount ?? 0;
          return (
            <div className={styles.field}>
              <span className={styles.fieldLabel}>Context</span>
              <span className={`${styles.fieldValue} ${styles.contextFieldValue}`}>
                <span>
                  <span className={styles.contextText}>{usedK}k / {totalK}k</span> · {pct.toFixed(0)}%
                  {compactCount > 0 && (
                    <span className={styles.compactInline}> · {compactCount}× compacted</span>
                  )}
                  {selectedSession.isCompacting && (
                    <span className={styles.compactingBadge}> ● compacting</span>
                  )}
                </span>
                <div className={styles.contextBar}>
                  <div className={styles.contextBarFill} style={{ width: `${pct}%`, background: barColor }} />
                </div>
              </span>
            </div>
          );
        })()}
        </section>
        <section className={styles.detailsCard}>
          <h4 className={styles.detailsCardTitle}>Activity</h4>
        {/* Whether Overlord's own terminal for this session is still running
            (was "(active)/(ended)" next to Launched from). */}
        {getLaunchInfo(selectedSession, isPty).category === 'pty' && (
          <div className={styles.field}>
            <span className={styles.fieldLabel}>Terminal</span>
            <span className={styles.fieldValue}>
              <span className={`${styles.statusDot} ${isPty ? styles.statusDotActive : styles.statusDotEnded}`} />
              {isPty ? 'running in Overlord' : 'ended'}
            </span>
          </div>
        )}
        <div className={styles.field}>
          <span className={styles.fieldLabel}>Duration</span>
          <span className={styles.fieldValue}>{formatDuration(selectedSession.startedAt)}</span>
        </div>
        <div className={styles.field}>
          <span className={styles.fieldLabel}>Started</span>
          <span className={styles.fieldValue}>{formatStartedAt(selectedSession.startedAt)}</span>
        </div>
        <div className={styles.field}>
          <span className={styles.fieldLabel}>Last activity</span>
          <span className={styles.fieldValue}>{new Date(selectedSession.lastActivity).toLocaleString()} · {formatRelativeTime(selectedSession.lastActivity)}</span>
        </div>
        {selectedSession.resumedFrom && (
          <div className={styles.field}>
            <span className={styles.fieldLabel}>Resumed from</span>
            <span
              className={styles.detailLink}
              title={selectedSession.resumedFrom}
            >
              {customNames?.[selectedSession.resumedFrom] ?? selectedSession.resumedFrom.slice(0, 8)}
            </span>
          </div>
        )}
        </section>
        <section className={styles.detailsCard}>
          <h4 className={styles.detailsCardTitle}>Identity</h4>
        <div className={styles.field}>
          <span className={styles.fieldLabel}>ID</span>
          <span className={styles.fieldValue} title={selectedSession.sessionId}>
            {selectedSession.sessionId.slice(0, 8)}
            <span className={styles.compactInline}> · PID {selectedSession.pid}</span>
            <button
              className={styles.copyIdButton}
              style={copyIdConfirm ? { color: '#22c55e', opacity: 1 } : undefined}
              title="Copy full session ID"
              onClick={() => {
                void navigator.clipboard.writeText(selectedSession.sessionId);
                setCopyIdConfirm(true);
                setTimeout(() => setCopyIdConfirm(false), 2000);
              }}
            >
              {copyIdConfirm ? (
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                  <path d="M2 6.5L4.5 9L10 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              ) : (
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                  <rect x="4.5" y="1.5" width="6" height="7.5" rx="1" stroke="currentColor" strokeWidth="1.2"/>
                  <path d="M7.5 1.5V1a.5.5 0 0 0-.5-.5H2A1 1 0 0 0 1 1.5V9a.5.5 0 0 0 .5.5H3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/>
                </svg>
              )}
            </button>
            {selectedSession.state !== 'closed' && (
              <button
                className={styles.killPidButton}
                title={`Kill process (PID ${selectedSession.pid})`}
                disabled={killing}
                onClick={() => {
                  setKilling(true);
                  fetch(`/api/sessions/${selectedSession.sessionId}/kill-process`, { method: 'POST' })
                    .catch(console.error)
                    .finally(() => setKilling(false));
                }}
              >
                {killing ? '…' : '✕'}
              </button>
            )}
          </span>
        </div>
        {selectedSession.overlordId && (
          <div className={styles.field}>
            <span className={styles.fieldLabel}>Ovr ID</span>
            <span className={styles.fieldValue} title={selectedSession.overlordId} style={{ fontFamily: 'monospace', fontSize: '0.8em', opacity: 0.7 }}>
              {selectedSession.overlordId}
              <button
                className={styles.copyIdButton}
                title="Copy overlord ID"
                onClick={() => { void navigator.clipboard.writeText(selectedSession.overlordId!); }}
              >
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                  <rect x="4.5" y="1.5" width="6" height="7.5" rx="1" stroke="currentColor" strokeWidth="1.2"/>
                  <path d="M7.5 1.5V1a.5.5 0 0 0-.5-.5H2A1 1 0 0 0 1 1.5V9a.5.5 0 0 0 .5.5H3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/>
                </svg>
              </button>
            </span>
          </div>
        )}
        <div className={styles.field}>
          <span className={styles.fieldLabel}>Workspace</span>
          <span className={`${styles.fieldValue} ${styles.cwd}`}>{selectedSession.cwd}</span>
        </div>
        {selectedSession.sessionHistory && selectedSession.sessionHistory.length > 0 && (
          <div className={styles.field} style={{ alignItems: 'flex-start' }}>
            <span className={styles.fieldLabel} style={{ paddingTop: '2px' }}>Lineage</span>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', flex: 1 }}>
              {selectedSession.sessionHistory.map((entry, i) => {
                const d = new Date(entry.attachedAt);
                const ts = `${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
                const isCurrent = entry.sessionId === selectedSession.sessionId;
                return (
                  <div key={entry.sessionId} style={{ display: 'flex', alignItems: 'center', gap: '6px', fontFamily: 'monospace', fontSize: '0.75em' }}>
                    <span style={{ opacity: 0.4, width: '80px', flexShrink: 0 }}>{ts}</span>
                    <span style={{ opacity: isCurrent ? 1 : 0.5, color: isCurrent ? 'var(--color-accent, #a78bfa)' : undefined }}>
                      {entry.sessionId.slice(0, 8)}
                    </span>
                    {i === selectedSession.sessionHistory!.length - 1 && (
                      <span style={{ opacity: 0.4, fontSize: '0.9em' }}>← current</span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
        </section>
      {!contextPanel && (
        <section className={styles.detailsCard}>
          <h4 className={styles.detailsCardTitle}>Work</h4>
        {selectedSession.jiraKeys && selectedSession.jiraKeys.length > 0 && (
          <div className={styles.field}>
            <span className={styles.fieldLabel}>
              Tickets
              <MetaRefreshButton sessionId={selectedSession.sessionId} styles={styles} />
            </span>
            <span className={styles.fieldValue}>
              <JiraChips
                keys={selectedSession.jiraKeys}
                baseUrl={jiraBaseUrl}
                sessionId={selectedSession.sessionId}
                onRename={(name) => onRename(selectedSession.sessionId, name)}
              />
            </span>
          </div>
        )}
        {selectedSession.prRefs && selectedSession.prRefs.length > 0 && (
          <div className={styles.field}>
            <span className={styles.fieldLabel}>
              Pull requests
              {/* One button refreshes both sets — it appears here only
                  when there is no Tickets row above to carry it. */}
              {!(selectedSession.jiraKeys && selectedSession.jiraKeys.length > 0) && (
                <MetaRefreshButton sessionId={selectedSession.sessionId} styles={styles} />
              )}
            </span>
            <span className={styles.fieldValue}>
              <PrChips
                refs={selectedSession.prRefs}
                sessionId={selectedSession.sessionId}
              />
            </span>
          </div>
        )}

        </section>
      )}
        {selectedSession.skillsUsed && selectedSession.skillsUsed.length > 0 && (
        <section className={styles.detailsCard}>
          <h4 className={styles.detailsCardTitle}>Loaded skills</h4>
          <div className={styles.field}>
            <span className={styles.fieldValue}>
              <SkillChips
                skills={selectedSession.skillsUsed}
                onSelect={(name) => { setSkillPickerInitial(name); setShowSkillPicker(true); }}
              />
            </span>
          </div>
        </section>
        )}
      {selectedSession.scheduledWakeupAt != null && (
        <section className={`${styles.detailsCard} ${styles.detailsCardWide}`}>
          <h4 className={styles.detailsCardTitle}>Scheduled</h4>
            <ScheduledWakeupsStats
            sessionId={selectedSession.sessionId}
            nextFireAt={selectedSession.scheduledWakeupAt}
            reason={selectedSession.scheduledWakeupReason}
          />
        </section>
      )}
        <section className={`${styles.detailsCard} ${styles.detailsCardWide}`}>
          <h4 className={styles.detailsCardTitle}>Connect</h4>
        {/* Resume / Connect section */}
        {(() => {
          const supportsExternalConnect = selectedSession.provider !== 'opencode';
          const availableModes = [
            onResumeSession ? 'overlord' : null,
            supportsExternalConnect && onOpenInTerminal ? 'terminal' : null,
            supportsExternalConnect && onOpenBridged ? 'bridged' : null,
          ].filter(Boolean) as ('overlord' | 'terminal' | 'bridged')[];
          const effectiveMode = availableModes.includes(connectMode) ? connectMode : (availableModes[0] ?? 'overlord');
          const isClosed = selectedSession.state === 'closed';
          const sid = selectedSession.sessionId;
          const marker = sid.slice(0, 8);
          const safeName = currentDisplayName.replace(/"/g, '-');
          const bridgeBin = bridgePath ? `"${bridgePath}"` : 'overlord-bridge';
          const directCmd = `cd "${selectedSession.cwd}" && claude --resume ${sid} --name "${currentDisplayName}"`;
          const bridgeCmd = `cd "${selectedSession.cwd}" && ${bridgeBin} --pipe overlord-${marker} -- claude --resume ${sid} --name "${safeName}___BRG:${marker}"`;

          const modeRows: { key: 'overlord' | 'terminal' | 'bridged'; label: string; cmd: string | null; available: boolean }[] = [
            { key: 'overlord', label: 'Overlord', cmd: null,       available: !!onResumeSession },
            { key: 'terminal', label: 'Terminal', cmd: directCmd,  available: !!onOpenInTerminal },
            { key: 'bridged',  label: 'Bridge',   cmd: bridgeCmd,  available: !!onOpenBridged },
          ];

          return (
            <div className={styles.resumeSection}>
              {/* Mode rows — type label left, command right */}
              <div className={styles.resumeModeRows}>
                {modeRows.filter(r => r.available).map(({ key, label, cmd }) => {
                  const active = effectiveMode === key;
                  return (
                    <div
                      key={key}
                      className={`${styles.resumeModeRow} ${active ? styles.resumeModeRowActive : ''}`}
                      onClick={() => setConnectMode(key)}
                    >
                      <span className={`${styles.resumeModeRowLabel} ${active ? styles.resumeModeRowLabelActive : ''}`}>{label}</span>
                      {cmd ? (
                        <>
                          <code className={`${styles.resumeModeRowCmd} ${active ? styles.resumeModeRowCmdActive : ''}`}>{cmd}</code>
                          <button
                            className={styles.resumeCopyBtn}
                            onClick={e => { e.stopPropagation(); navigator.clipboard.writeText(cmd); }}
                            title="Copy"
                          >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                          </button>
                        </>
                      ) : (
                        <span className={styles.resumeModeRowHint}>Spawns a PTY session managed inside Overlord</span>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Action row */}
              <div className={styles.resumeActions}>
                {effectiveMode === 'overlord' && onResumeSession && (
                  <button
                    className={`${styles.resumeActionBtn} ${resuming ? styles.resumeButtonPending : ''}`}
                    disabled={resuming}
                    onClick={() => { setResuming(true); onResumeSession(sid, selectedSession.cwd); }}
                  >
                    {resuming ? 'Starting…' : isClosed ? 'Resume in Overlord' : 'Attach in Overlord'}
                  </button>
                )}
                {effectiveMode === 'terminal' && onOpenInTerminal && (
                  <button
                    className={`${styles.resumeActionBtn} ${openingTerminal ? styles.resumeButtonPending : ''}`}
                    disabled={openingTerminal}
                    onClick={() => { setOpeningTerminal(true); onOpenInTerminal(sid, selectedSession.cwd); setTimeout(() => setOpeningTerminal(false), 2000); }}
                  >
                    {openingTerminal ? 'Opening…' : isClosed ? 'Open in Terminal' : 'Attach in Terminal'}
                  </button>
                )}
                {effectiveMode === 'bridged' && onOpenBridged && (
                  <button
                    className={`${styles.resumeActionBtn} ${openingBridged ? styles.resumeButtonPending : ''}`}
                    disabled={openingBridged}
                    onClick={() => { setOpeningBridged(true); onOpenBridged(sid, selectedSession.cwd); setTimeout(() => setOpeningBridged(false), 3000); }}
                  >
                    {openingBridged ? 'Opening…' : isClosed ? 'Open in Bridge' : 'Attach in Bridge'}
                  </button>
                )}
                {selectedSession.state !== 'closed' && (
                  <button
                    className={`${styles.resumeKillBtn} ${killing ? styles.resumeButtonPending : ''}`}
                    disabled={killing}
                    onClick={() => {
                      setKilling(true);
                      fetch(`/api/sessions/${sid}/kill-process`, { method: 'POST' })
                        .catch(console.error)
                        .finally(() => setKilling(false));
                    }}
                  >
                    {killing ? 'Killing…' : 'Kill Session'}
                  </button>
                )}
              </div>
            </div>
          );
        })()}
        </section>
      </div>
    </div>
  );
}
