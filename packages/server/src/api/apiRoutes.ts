import * as fs from 'fs';
import * as os from 'os';
import { join, resolve, dirname, basename, extname, sep, isAbsolute, relative } from 'path';
import { fileURLToPath } from 'url';
import { sessionStore, scrubReplacedBy } from '../session/sessionStore.js';
import { readGridText, serializeGrid } from '../pty/screenGrid.js';
import { getCachedJiraTitle, getJiraCacheStats } from '../session/jiraTitleCache.js';
import { getJiraDetail } from '../session/jiraDetailCache.js';
import { getPrDetail } from '../git/prDetailCache.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

import { exec, execFile, execSync } from 'child_process';
import express from 'express';
import type { Express } from 'express';
import type { WebSocket } from 'ws';
import type { StateManager } from '../session/stateManager.js';
import { mergeByTime, resolveTranscriptPath, TICKET_ORDER_MAX } from '../session/stateManager.js';
import { searchTranscripts, type ConversationSource } from '../search/transcriptIndex.js';
import type { PtyManager } from '../pty/ptyManager.js';
import { injectText } from '../pty/consoleInjector.js';
import { injectViaPipe, bridgeManager, getBridgePath } from '../pty/pipeInjector.js';
import { detectModeFromText } from '../session/modeDetect.js';
import { splitPrRef } from '../git/prRef.js';
import { injectViaMac } from '../pty/macInjector.js';
import { scheduleInject, shouldUseExtraEnter } from '../pty/injectScheduler.js';
import { spawnClaudeSession } from '../pty/spawnSession.js';
import { registerSessionContinuationRoutes } from './sessionContinuationRoutes.js';
import { findTranscriptPathAnywhere, findTranscriptPath, readActivityBefore, readTranscriptState, readScheduledWakeups, clearSessionCaches, markTranscriptDirty } from '../session/transcriptReader.js';
import { runClaudeQuery, NO_TOOLS_ARGS } from '../ai/claudeQuery.js';
import { runSideTask } from '../ai/sideTasks.js';
import { readGitAhead, readGitStatus } from '../git/gitStatus.js';
import { autoFetchSkipReason, gitFetch, readLastFetch } from '../git/gitFetch.js';
import { getRepoIdent } from '../git/prCache.js';
import { globalSettingsStore, sanitizeVoiceOverride } from '../session/globalSettingsStore.js';
import { getLazyMcpStatus } from '../pty/lazyMcp.js';
import { macSpeechAvailability, macLangOnDevice } from '../speech/macSpeech.js';
import { scratchpadStore } from '../session/scratchpadStore.js';
import { noteStore, isNoteId, notePreview } from '../session/noteStore.js';
import { archiveManager } from '../archive/archiveManager.js';
import { ArchivePrState } from '../archive/archivePrState.js';
import { computeArchiveStats } from '../archive/archiveStats.js';
import { getBrainContext, invalidateBrainCache, pruneMemoryIndex, appendMemoryIndex, projectMemoryDir } from '../brain/brainContext.js';
import { registerAgentNoteRoutes } from './agentNoteRoutes.js';
import { backupNotes } from '../session/noteBackup.js';
import { readRoomConfig, writeRoomConfig, sessionRoomCwd, slugForCwd } from '../session/roomConfig.js';
import { liteInactive, liteSessionDetails } from '../session/liteSnapshot.js';
import { selectStaleSessions } from '../session/staleSessions.js';
import { registerTodoGroupRoutes } from './todoGroupRoutes.js';
import { registerViewRoutes } from './viewRoutes.js';
import { registerSessionAdminRoutes } from './sessionAdminRoutes.js';
import { registerConversationTrimRoutes } from './conversationTrimRoutes.js';
import type { Pin } from '../types.js';
import { log } from '../logger.js';
import { artifactStore } from '../artifacts/artifactStore.js';
import type { Artifact, ArtifactChangedEvent, ArtifactKind, ArtifactStatus } from '../artifacts/types.js';
import { WORKER_ICONS, isWorkerIcon, isDeskSpan, isManagedProvider } from '../types.js';
import { killProcessTree } from '../pty/processTree.js';
import { closeSessionNow } from './closeSession.js';
import { isPendingStopAction, stepPendingStop, PENDING_STOP_CHECK_MS } from '../session/pendingStop.js';
import { resolveAllowedPath } from './pathGuard.js';
import { resolvePathCandidates } from './pathCandidates.js';
import { getProgressCards, getProgressHistory, ingestPushed } from '../session/progressStore.js';
import { instructionsFor, writeInstructions, syncCodexAgentsMd, syncAntigravityRules } from '../session/agentInstructions.js';
import { ensureFolderSharedConfig, isSharedAgentConfigEnabled, sharedAgentStatus, unlinkFolder } from '../session/sharedAgentConfig.js';
import { registerPinRoutes, type PinTarget } from './pinRoutes.js';
import { getProviderAvailability, resolveProviderBinary } from '../pty/providerAvailability.js';
import { deliverToCodex } from '../pty/codexDelivery.js';
import { parseClaudeModel, CLAUDE_MODEL_ERROR } from '../pty/claudeModel.js';
import type { Session } from '../types.js';
import { openClosedSession, hasLivePty } from '../session/autoResumeBootstrap.js';
import { findExistingClaudeResumePid } from './wsHandler.js';
import { listRoomFiles, checkRoomFile, readRoomFileText, validateRoomFileContent, invalidateRoomFiles, readRoomFileDiff, createRoomFile } from './roomFiles.js';

const BTW_MAX_CHARS = 4000;
const BTW_TIMEOUT_MS = 120_000;
// Measured on a trivial prompt: default (opus-class) model ~9s, sonnet ~2.8s,
// haiku ~2.5s — most of that is `claude -p` startup, so take the fastest model.
const BTW_MODEL = process.env.OVERLORD_BTW_MODEL || 'haiku';

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
};

/** Brain file routes only ever touch ~/.claude/ or the room's own cwd — never arbitrary paths. */
export function isInBrainScope(resolved: string, cwd: string): boolean {
  const homeDir = resolve(os.homedir(), '.claude');
  const cwdResolved = resolve(cwd);
  // `sep`, not '/': on Windows the POSIX separator never matched, so the
  // prefix test silently passed nothing.
  return resolved.startsWith(homeDir + sep) || resolved === homeDir
    || resolved.startsWith(cwdResolved + sep) || resolved === cwdResolved;
}

/**
 * Route-level wrapper around `resolveAllowedPath`: writes the error response and
 * returns null so callers can `if (!p) return;`.
 */
function guardPath(raw: unknown, res: express.Response, mode: 'file' | 'browse' = 'file'): string | null {
  const verdict = resolveAllowedPath(raw, { mode });
  if (verdict.ok) return verdict.path;
  log('info', `guard: rejected path`, { extra: `${verdict.reason} — ${typeof raw === 'string' ? raw : '(non-string)'}` });
  res.status(verdict.status).json({ error: verdict.reason });
  return null;
}

/** A per-project memory note: ~/.claude/projects/<slug>/memory/<name>.md */
export function isMemoryFilePath(resolved: string): boolean {
  const memoryRoot = resolve(os.homedir(), '.claude', 'projects');
  // `sep`, not '/': on Windows the POSIX separator never matched, so every memory save 403'd.
  return resolved.startsWith(memoryRoot + sep)
    && resolved.endsWith('.md')
    && resolved.split(sep).includes('memory');
}

/** True when `child` sits strictly inside `root` (lexically, after resolve). */
function relInside(root: string, child: string): string[] | null {
  const rel = relative(root, child);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel.split(sep);
}

/**
 * A skill (`<cwd|~>/.claude/skills/<name>/SKILL.md`) or agent
 * (`<cwd|~>/.claude/agents/<name>.md` or `agents/<name>/<file>.md`) definition file.
 */
export function isSkillOrAgentFilePath(resolved: string, cwd: string): boolean {
  if (!resolved.endsWith('.md')) return false;
  for (const base of [resolve(cwd, '.claude'), resolve(os.homedir(), '.claude')]) {
    const skill = relInside(join(base, 'skills'), resolved);
    if (skill && skill.length === 2 && skill[1] === 'SKILL.md') return true;
    const agent = relInside(join(base, 'agents'), resolved);
    if (agent && agent.length >= 1 && agent.length <= 2) return true;
  }
  return false;
}

export type BrainNewKind = 'memory' | 'skill' | 'agent' | 'identity';
const BRAIN_MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const;

/** Lowercase kebab slug for a new brain file name; '' when nothing usable is left. */
export function slugifyBrainName(raw: string): string {
  return raw
    .replace(/ł/g, 'l').replace(/Ł/g, 'L')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64);
}

/** One-line YAML scalar: no newlines, quoted when it carries YAML-significant characters. */
function yamlScalar(v: string): string {
  const flat = v.replace(/\s*\r?\n\s*/g, ' ').trim();
  return /^[\w\s.,()'/-]*$/.test(flat) && !/^\s|\s$/.test(flat) ? flat : JSON.stringify(flat);
}

export interface BrainNewPlan {
  path: string;
  content: string;
  /** Memory only: the MEMORY.md pointer line to append. */
  indexLine?: string;
}

/**
 * Where a new brain file goes and what it starts with. Pure: the caller writes it.
 * Returns an error string for bad input.
 */
export function planBrainNewFile(input: {
  cwd: string;
  kind: BrainNewKind;
  scope?: 'project' | 'user';
  name?: string;
  description?: string;
  memoryType?: string;
  memoryDir: string;
  home?: string;
}): BrainNewPlan | { error: string } {
  const home = input.home ?? os.homedir();
  const title = (input.name ?? '').trim();
  const description = (input.description ?? '').trim();
  const base = input.scope === 'user' ? join(home, '.claude') : join(input.cwd, '.claude');
  if (input.kind === 'identity') {
    const name = basename(input.cwd) || 'Project';
    return { path: join(input.cwd, 'CLAUDE.md'), content: `# CLAUDE.md\n\n## Project\n\n**${name}** — ${description || 'what this project is.'}\n` };
  }
  const slug = slugifyBrainName(title);
  if (!slug) return { error: 'name required' };
  const desc = description || 'TODO: one line on when to use this';
  if (input.kind === 'skill') {
    return {
      path: join(base, 'skills', slug, 'SKILL.md'),
      content: `---\nname: ${slug}\ndescription: ${yamlScalar(desc)}\n---\n\n# ${title}\n\n`,
    };
  }
  if (input.kind === 'agent') {
    return {
      path: join(base, 'agents', `${slug}.md`),
      content: `---\nname: ${slug}\ndescription: ${yamlScalar(desc)}\n---\n\nYou are ${title}.\n`,
    };
  }
  if (input.kind === 'memory') {
    const type = (BRAIN_MEMORY_TYPES as readonly string[]).includes(input.memoryType ?? '') ? input.memoryType! : 'project';
    const file = `${type}_${slug.replace(/-/g, '_')}.md`;
    const hook = (description || title).replace(/\s*\r?\n\s*/g, ' ');
    return {
      path: join(input.memoryDir, file),
      content: `---\nname: ${slug}\ndescription: ${yamlScalar(description || title)}\nmetadata:\n  type: ${type}\n---\n\n`,
      indexLine: `- [${title.replace(/[[\]]/g, '')}](${file}) — ${hook}`,
    };
  }
  return { error: 'unknown kind' };
}

export interface PtyMaps {
  ovrToPty: Map<string, string>;     // ovrId → ptySessionId
  ptyToOvr: Map<string, string>;     // ptySessionId → ovrId
  linkageTracker: import('../session/ptyLinkageTracker.js').PtyLinkageTracker;
}

export function registerApiRoutes(
  app: Express,
  stateManager: StateManager,
  ptyManager: PtyManager,
  ptyMaps: PtyMaps,
  deleteSession: (sessionId: string, pid?: number, reason?: string) => void,
  ptyOutputBuffer: Map<string, Buffer[]>,
  broadcastRaw?: (msg: object) => void,
): void {
  const { ovrToPty, ptyToOvr, linkageTracker } = ptyMaps;
  // Archived PR chips show the PR's current state, not the one at archive time.
  const archivePrState = new ArchivePrState(stateManager.getPrHistoryStore());

  // Server info endpoint — returns bridge binary path and platform
  app.get('/api/info', (_req, res) => {
    res.json({ bridgePath: getBridgePath(), platform: process.platform });
  });

  app.get('/api/lazy-mcp', async (_req, res) => {
    res.json(await getLazyMcpStatus());
  });

  // Whether the native macOS speech engine can be offered in Settings.
  app.get('/api/speech/mac', (_req, res) => {
    res.json(macSpeechAvailability());
  });

  // Does this Mac recognize the language on-device? The client falls back to
  // Chrome for one that it does not (voiceInput.macFallback).
  app.get('/api/speech/mac/lang', async (req, res) => {
    const lang = typeof req.query.lang === 'string' ? req.query.lang.trim() : '';
    if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/i.test(lang)) { res.status(400).json({ error: 'lang must be a BCP-47 tag' }); return; }
    res.json({ lang, onDevice: await macLangOnDevice(lang) });
  });

  app.get('/api/stats', (_req, res) => {
    res.json(stateManager.getStats());
  });

  // PR hover card: description, checks, reviews, what it waits on. On demand.
  app.get('/api/pr-detail', async (req, res) => {
    const ref = typeof req.query.ref === 'string' ? req.query.ref : '';
    const r = await getPrDetail(ref);
    if (r.ok) { res.json(r.detail); return; }
    const status = r.reason === 'bad-ref' ? 400 : r.reason === 'not-found' ? 404 : 502;
    res.status(status).json({ error: r.reason });
  });

  // Ticket hover card: description + last comment, fetched on demand.
  app.get('/api/jira/:key/detail', async (req, res) => {
    const key = String(req.params.key ?? '').toUpperCase();
    if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(key)) { res.status(400).json({ error: 'bad-key' }); return; }
    const r = await getJiraDetail(key);
    if (r.ok) { res.json(r.detail); return; }
    const status = r.reason === 'no-credentials' ? 503 : r.reason === 'not-found' ? 404 : 502;
    res.status(status).json({ error: r.reason });
  });

  app.get('/api/settings', (_req, res) => {
    const s = globalSettingsStore.get();
    res.json({
      ...s,
      jiraApiToken: s.jiraApiToken ? '***' : '',
    });
  });

  app.patch('/api/settings', express.json(), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const partial: Record<string, unknown> = {};
    if (typeof body.disableBackgroundLLM === 'boolean') {
      partial.disableBackgroundLLM = body.disableBackgroundLLM;
    }
    if (typeof body.autoResumeOnRestart === 'boolean') {
      partial.autoResumeOnRestart = body.autoResumeOnRestart;
    }
    if (typeof body.persistentPtys === 'boolean') {
      partial.persistentPtys = body.persistentPtys;
    }
    if (typeof body.groupWorktrees === 'boolean') partial.groupWorktrees = body.groupWorktrees;
    if (typeof body.sharedAgentConfig === 'boolean') {
      partial.sharedAgentConfig = body.sharedAgentConfig;
    }
    if (typeof body.showStickyUserMessage === 'boolean') {
      partial.showStickyUserMessage = body.showStickyUserMessage;
    }
    if (typeof body.showRoomTabSessions === 'boolean') {
      partial.showRoomTabSessions = body.showRoomTabSessions;
    }
    if (typeof body.agentSpeechMuted === 'boolean') {
      partial.agentSpeechMuted = body.agentSpeechMuted;
    }
    if (typeof body.jiraBaseUrl === 'string') {
      partial.jiraBaseUrl = body.jiraBaseUrl;
    }
    if (typeof body.jiraProjects === 'string') {
      partial.jiraProjects = body.jiraProjects;
    }
    if (typeof body.jiraEmail === 'string') {
      partial.jiraEmail = body.jiraEmail;
    }
    // "***" is the sentinel we return from GET — treat it as "leave unchanged".
    if (typeof body.jiraApiToken === 'string' && body.jiraApiToken !== '***') {
      partial.jiraApiToken = body.jiraApiToken;
    }
    // Nested; every field inside is validated by the store's sanitizeVoice, and
    // patch() merges it key-by-key so a single-field PATCH keeps the rest.
    if (body.voiceInput && typeof body.voiceInput === 'object' && !Array.isArray(body.voiceInput)) {
      partial.voiceInput = body.voiceInput;
    }
    // Nested; validated by sanitizeLazyMcp and merged per server in patch().
    if (body.lazyMcp && typeof body.lazyMcp === 'object' && !Array.isArray(body.lazyMcp)) {
      partial.lazyMcp = body.lazyMcp;
    }
    // Default provider / mode for new sessions; values validated by sanitize().
    if (typeof body.defaultProvider === 'string') partial.defaultProvider = body.defaultProvider;
    if (typeof body.defaultMode === 'string') partial.defaultMode = body.defaultMode;
    if (typeof body.autoTitle === 'boolean') partial.autoTitle = body.autoTitle;
    if (typeof body.autoTitleWords === 'number') partial.autoTitleWords = body.autoTitleWords;
    // Shared room / session order; entries validated and capped by sanitize().
    if (Array.isArray(body.roomsListOrder)) partial.roomsListOrder = body.roomsListOrder;
    if (body.roomSessionOrder && typeof body.roomSessionOrder === 'object' && !Array.isArray(body.roomSessionOrder)) {
      partial.roomSessionOrder = body.roomSessionOrder;
    }
    const next = globalSettingsStore.patch(partial);
    res.json({
      ...next,
      jiraApiToken: next.jiraApiToken ? '***' : '',
    });
  });

  // `/btw <question>` from the header search box: a one-shot internal agent
  // answer surfaced as a toast. No session, no transcript — the query worker
  // spawns a throwaway `claude -p` and the reply is returned inline.
  app.post('/api/btw', express.json({ limit: '64kb' }), async (req, res) => {
    const text = typeof (req.body ?? {}).text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'text (string) required' });
    if (text.length > BTW_MAX_CHARS) return res.status(413).json({ error: `text exceeds ${BTW_MAX_CHARS} chars` });
    const prompt = [
      'You are a quick side-question assistant inside a developer dashboard.',
      'Answer the question below directly and concisely in plain text (no markdown headers, no code fences unless essential).',
      'Aim for 1-4 short sentences; the reply is shown in a small toast notification.',
      '',
      `Question: ${text}`,
    ].join('\n');
    try {
      const answer = await runClaudeQuery(prompt, BTW_TIMEOUT_MS, undefined, {
        model: BTW_MODEL,
        extraArgs: [...NO_TOOLS_ARGS],
        priority: true,
      });
      res.json({ question: text, answer });
    } catch (err) {
      const message = (err as Error).message || 'btw query failed';
      log('info', 'btw query failed', { extra: message });
      res.status(502).json({ error: message });
    }
  });

  // "Generate a title" / "Summarize this conversation" without prompting the
  // session's agent: a hidden `claude -p` reads the transcript and the result
  // is applied to the session (rename / summary card). Answers 202 at once.
  app.post('/api/sessions/:sessionId/side-task', express.json(), (req, res) => {
    const { sessionId } = req.params;
    const kind = (req.body ?? {}).kind;
    if (kind !== 'title' && kind !== 'summary') return res.status(400).json({ error: "kind must be 'title' or 'summary'" });
    const session = stateManager.getSession(sessionId);
    if (!session) return res.status(404).json({ error: 'session not found' });
    if (session.sideTask?.state === 'running') return res.status(409).json({ error: `${session.sideTask.kind} already running` });
    const transcriptPath = resolveTranscriptPath(session);
    if (!transcriptPath) return res.status(422).json({ error: 'no transcript yet' });
    stateManager.setSideTask(sessionId, { kind, state: 'running' });
    res.status(202).json({ ok: true });
    void runSideTask(kind, transcriptPath, {
      jiraKeys: session.jiraKeys,
      branch: stateManager.gitBranchFor(session.cwd),
      currentName: session.proposedName,
    }).then((result) => {
      if (kind === 'title') stateManager.applySideTitle(sessionId, result);
      else stateManager.addSideSummary(sessionId, result);
      stateManager.setSideTask(sessionId, undefined);
    }).catch((err: Error) => {
      log('info', 'side task failed', { sessionId, extra: `${kind}: ${err.message}` });
      const failed = { kind, state: 'failed' as const, error: err.message.slice(0, 200) };
      stateManager.setSideTask(sessionId, failed);
      // The failure line is a notice, not state: clear it after a minute.
      setTimeout(() => {
        if (stateManager.getSession(sessionId)?.sideTask === failed) stateManager.setSideTask(sessionId, undefined);
      }, 60_000).unref?.();
    });
  });

  app.get('/api/scratchpad', (_req, res) => {
    res.json(scratchpadStore.load());
  });

  app.put('/api/scratchpad', express.json({ limit: '1mb' }), (req, res) => {
    const content = (req.body ?? {}).content;
    if (typeof content !== 'string') return res.status(400).json({ error: 'content (string) required' });
    try {
      res.json(scratchpadStore.save(content));
    } catch (err) {
      res.status(413).json({ error: (err as Error).message });
    }
  });

  // Git status for a room cwd. Only allowed for cwds matching a known room
  // to prevent arbitrary path probing from the browser.
  app.get('/api/git/status', async (req, res) => {
    const cwd = String(req.query.cwd ?? '');
    if (!cwd) return res.status(400).json({ error: 'cwd required' });
    if (!stateManager.isKnownRoomCwd(cwd)) return res.status(404).json({ error: 'unknown cwd' });
    const [status, ident] = await Promise.all([readGitStatus(cwd, stateManager.getPrCache()), getRepoIdent(cwd)]);
    if (!status) return res.status(404).json({ error: 'not a git repo' });
    stateManager.noteLiveGitStatus(cwd, {
      ahead: status.ahead, behind: status.behind, upstream: status.upstream ?? null,
      dirty: new Set([...status.staged, ...status.modified, ...status.conflicted]).size,
    });
    res.json({ ...status, repo: ident ? `${ident.owner}/${ident.repo}` : null });
  });

  // One `git fetch` for a room cwd: on the user's click, or `auto` from an open
  // panel — then at most once per AUTO_FETCH_MIN_AGE_MS per checkout, and not at
  // all with OVERLORD_AUTO_FETCH=0. The server itself has no fetch timer. Then
  // re-reads ahead/behind so the snapshot shows the fresh state.
  app.post('/api/git/fetch', express.json(), async (req, res) => {
    const cwd = String((req.body ?? {}).cwd ?? '');
    if (!cwd) return res.status(400).json({ error: 'cwd required' });
    if (!stateManager.isKnownRoomCwd(cwd)) return res.status(404).json({ error: 'unknown cwd' });
    if ((req.body ?? {}).auto === true) {
      const skipped = autoFetchSkipReason(readLastFetch(cwd), Date.now(), process.env.OVERLORD_AUTO_FETCH);
      if (skipped) return res.json({ ok: true, skipped });
    }
    const error = await gitFetch(cwd);
    if (error) return res.status(502).json({ error });
    const status = await readGitAhead(cwd);
    if (!status) return res.status(404).json({ error: 'not a git repo' });
    stateManager.noteLiveGitStatus(cwd, { ahead: status.ahead, behind: status.behind, upstream: status.upstream, dirty: status.dirty });
    res.json({ ok: true, ahead: status.ahead, behind: status.behind, fetchedAt: readLastFetch(cwd) });
  });

  // PR metadata + checks for a room cwd — lazy endpoint, awaits gh fetches.
  // Separated from /api/git/status so the tooltip can render local git data
  // immediately while PR/checks stream in independently.
  app.get('/api/git/pr', async (req, res) => {
    const cwd = String(req.query.cwd ?? '');
    const branch = String(req.query.branch ?? '');
    if (!cwd || !branch) return res.status(400).json({ error: 'cwd and branch required' });
    if (!stateManager.isKnownRoomCwd(cwd)) return res.status(404).json({ error: 'unknown cwd' });
    const full = await stateManager.getPrCache().getOrFetchFull(cwd, branch);
    res.json(full);
  });

  // Recent PRs for the room: the gh user's PRs in the repo, straight from
  // GitHub, so a PR whose branch lives in another worktree still shows.
  // Fallback when GitHub can't answer: the per-room history prCache records
  // as it observes PRs (persisted to disk). A tooltip open is a user click, so
  // non-merged entries are re-fetched first — otherwise they stay stale.
  app.get('/api/git/pr-history', async (req, res) => {
    const cwd = String(req.query.cwd ?? '');
    if (!cwd) return res.status(400).json({ error: 'cwd required' });
    if (!stateManager.isKnownRoomCwd(cwd)) return res.status(404).json({ error: 'unknown cwd' });
    const fromGitHub = await stateManager.getPrCache().listRecentFromGitHub(cwd);
    if (fromGitHub) return res.json({ entries: fromGitHub });
    await stateManager.getPrCache().refreshHistory(cwd);
    const entries = stateManager.getPrHistoryStore().list(cwd);
    res.json({ entries });
  });

  // Debug endpoint: spawn a test session
  app.post('/api/debug/spawn', express.json(), (req, res) => {
    const cwd = String(req.body?.cwd ?? process.cwd());
    const name = req.body?.name ? String(req.body.name) : undefined;
    const ptySessionId = `pty-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    stateManager.trackPendingPtySpawn(cwd, ptySessionId);
    const args = ['--name', `${name ? name + '___OVR:' : '___OVR:'}${ptySessionId}`];
    try {
      ptyManager.spawn(ptySessionId, cwd, 80, 24, args);
      log('pty:started', 'PTY test spawn', { sessionId: ptySessionId });
      res.json({ ok: true, ptySessionId });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Spawn a new Claude session in a target workspace, optionally with an
  // initial prompt injected once the TUI is ready. Used by the overlord-spawn
  // skill for cross-workspace, programmatic session creation.
  app.post('/api/sessions/spawn', express.json(), (req, res) => {
    const cwd = req.body?.cwd ? String(req.body.cwd) : '';
    if (!cwd) { res.status(400).json({ error: 'cwd required' }); return; }
    if (!broadcastRaw) { res.status(500).json({ error: 'broadcast unavailable' }); return; }
    const name = req.body?.name ? String(req.body.name) : undefined;
    const prompt = req.body?.prompt ? String(req.body.prompt) : undefined;
    const cols = req.body?.cols ? Number(req.body.cols) : undefined;
    const rows = req.body?.rows ? Number(req.body.rows) : undefined;
    // Optional avatar glyph — same validation as PUT /api/sessions/:id/icon.
    // Applied at session creation, so the caller doesn't have to resolve the
    // Claude sessionId (which spawn doesn't return) just to set an icon.
    const icon = req.body?.icon;
    if (icon !== undefined && !isWorkerIcon(icon)) {
      res.status(400).json({ error: `icon must be one of: ${WORKER_ICONS.join(', ')}` });
      return;
    }
    const parsedModel = parseClaudeModel(req.body?.model);
    if (!parsedModel.ok) { res.status(400).json({ error: CLAUDE_MODEL_ERROR }); return; }
    try {
      const { ovrId, ptySessionId } = spawnClaudeSession(
        { ptyManager, stateManager, ovrToPty, ptyToOvr, broadcastRaw },
        { cwd, name, prompt, cols, rows, icon, model: parsedModel.model },
      );
      res.json({ ok: true, sessionId: ovrId, ptySessionId });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  if (broadcastRaw) registerSessionContinuationRoutes(app, { stateManager, ptyManager, ovrToPty, ptyToOvr, broadcastRaw }, {
    hasLivePty: (sessionId) => hasLivePty(sessionId, { ovrToPty, ptyManager }),
    open: (sessionId, prompt) => openSession(sessionId, prompt),
    send: async (session, text) => {
      const ptyId = ovrToPty.get(session.overlordId ?? session.sessionId);
      if (session.provider === 'codex' && ptyId && ptyManager.has(ptyId)) {
        deliverToCodex({ stateManager, ptyManager, ovrToPty }, session, ptyId, text, broadcastRaw);
      } else await injectIntoSession(session, text);
    },
  });

  // Background-command progress cards (live + persisted) and one card's full history.
  // Keyed by claude sessionId — closed sessions are not in memory but keep their cards.
  app.get('/api/sessions/:sessionId/progress', (req, res) => {
    const { sessionId } = req.params;
    if (!/^[\w-]+$/.test(sessionId)) { res.status(400).json({ error: 'bad sessionId' }); return; }
    res.json({ cards: getProgressCards(sessionId) });
  });
  app.get('/api/sessions/:sessionId/progress/:toolUseId', (req, res) => {
    const { sessionId, toolUseId } = req.params;
    if (!/^[\w-]+$/.test(sessionId) || !/^[\w.:-]+$/.test(toolUseId)) { res.status(400).json({ error: 'bad id' }); return; }
    res.json({ entries: getProgressHistory(sessionId, toolUseId) });
  });

  // Agents' voice mute, read by the `say` shim (bin/say) before every call.
  app.get('/api/speech/agent-muted', (_req, res) => {
    res.json({ muted: !!globalSettingsStore.get().agentSpeechMuted });
  });
  // A `say` the shim swallowed while muted: its text joins the session's
  // conversation. Identity like /api/progress: ptyId, overlordId or sessionId.
  app.post('/api/speech/muted-say', express.json(), (req, res) => {
    // `heard: true` — a `say` that was spoken aloud; shown so a phone user sees it too.
    const { ptyId, overlordId, sessionId, text, heard } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof text !== 'string' || !text.trim()) { res.status(400).json({ error: 'text required' }); return; }
    const id = typeof sessionId === 'string' && sessionId ? sessionId
      : typeof overlordId === 'string' && overlordId ? overlordId
      : typeof ptyId === 'string' && ptyId ? (ptyToOvr.get(ptyId) ?? ptyId)
      : undefined;
    if (!id) { res.status(400).json({ error: 'ptyId, overlordId or sessionId required' }); return; }
    const ok = stateManager.addMutedSpeech(id, text.trim().slice(0, 4000), Date.now(), heard !== true);
    if (!ok) { res.status(404).json({ error: 'session not found' }); return; }
    res.json({ ok: true });
  });

  // One `::progress` line pushed by a watcher (bin/ovr-watch). The path for
  // sessions with no output file to tail (Codex). Identity: OVERLORD_PTY_ID from
  // the spawn env, or an explicit ovrId / claude sessionId.
  app.post('/api/progress', express.json(), (req, res) => {
    const { ptyId, ovrId, sessionId, watchId, line } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof watchId !== 'string' || !/^[\w.-]{1,120}$/.test(watchId)) { res.status(400).json({ error: 'watchId required' }); return; }
    if (typeof line !== 'string' || line.length === 0 || line.length > 4000) { res.status(400).json({ error: 'line required' }); return; }
    const resolvedOvr = typeof ovrId === 'string' ? ovrId
      : typeof ptyId === 'string' ? (ptyToOvr.get(ptyId) ?? ptyId)
      : undefined;
    const session = typeof sessionId === 'string' ? stateManager.getSession(sessionId)
      : resolvedOvr ? stateManager.getActiveClaudeByOvr(resolvedOvr)
      : undefined;
    if (!session) { res.status(404).json({ error: 'session not found' }); return; }
    if (ingestPushed(session.sessionId, watchId, line)) stateManager.refreshProgressCards(session.sessionId);
    res.json({ ok: true });
  });

  // ── Pins: links pinned to a session or a room ────────────────────────────
  // Target: { cwd } = room; { overlordId | ptyId | sessionId } = session, plus
  // `room: true` to pin to that session's room instead (bin/ovr pin --room).
  const resolvePinTarget = (src: Record<string, unknown>): PinTarget | { status: number; error: string } => {
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    const wantRoom = src.room === true || src.room === 'true' || src.room === '1';
    const cwd = str(src.cwd);
    if (cwd) {
      if (!stateManager.isKnownRoomCwd(cwd)) return { status: 404, error: 'unknown cwd' };
      return { kind: 'room', cwd, pins: readRoomConfig(cwd).pins };
    }
    const ptyId = str(src.ptyId);
    const ovrId = str(src.overlordId) ?? (ptyId ? (ptyToOvr.get(ptyId) ?? ptyId) : undefined);
    const sessionId = str(src.sessionId);
    let rec = ovrId ? sessionStore.getByOverlordId(ovrId) : sessionId ? sessionStore.getBySessionId(sessionId) : undefined;
    if (!rec) {
      const live = ovrId ? stateManager.getActiveClaudeByOvr(ovrId) : sessionId ? stateManager.getSession(sessionId) : undefined;
      if (live) rec = sessionStore.ensureFromLive(live);
    }
    if (!ovrId && !sessionId) return { status: 400, error: 'cwd, overlordId, ptyId or sessionId required' };
    if (!rec) return { status: 404, error: 'session not found' };
    // The room the session is shown in — a moved session pins to its new room.
    if (wantRoom) { const cwd = sessionRoomCwd(rec); return { kind: 'room', cwd, pins: readRoomConfig(cwd).pins }; }
    return { kind: 'session', ovrId: rec.overlordId, pins: rec.pins };
  };

  // ── Rooms: list, and move a session between them ─────────────────────────
  app.get('/api/rooms', (_req, res) => {
    res.json({ rooms: stateManager.listRooms() });
  });

  // body: { overlordId | ptyId | sessionId, room: <id | folder | name> | null, group?: string | null }
  // null = back to the room of the folder the session runs in. The move is
  // logical (see stateManager.moveSessionToRoom) — the process does not move.
  app.post('/api/sessions/room', express.json(), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.room !== null && (typeof body.room !== 'string' || !body.room.trim())) {
      res.status(400).json({ error: 'room must be a room id, folder or name, or null' });
      return;
    }
    if (body.group !== undefined && body.group !== null && (typeof body.group !== 'string' || !body.group.trim() || body.group.length > 40)) {
      res.status(400).json({ error: 'group must be an existing group name (max 40 chars), or null' });
      return;
    }
    const t = resolvePinTarget({ overlordId: body.overlordId, ptyId: body.ptyId, sessionId: body.sessionId });
    if ('error' in t) { res.status(t.status).json({ error: t.error }); return; }
    if (t.kind !== 'session') { res.status(400).json({ error: 'overlordId, ptyId or sessionId required' }); return; }
    const result = stateManager.moveSessionToRoom(t.ovrId, body.room as string | null, typeof body.group === 'string' ? body.group.trim() : body.group as null | undefined);
    if (!result.ok) { res.status(result.status).json({ error: result.error, candidates: result.candidates }); return; }
    res.json(result);
  });
  const savePins = (t: PinTarget, pins: Pin[]): boolean => {
    if (t.kind === 'session') return stateManager.setSessionPins(t.ovrId, pins);
    stateManager.setRoomPins(t.cwd, pins);
    // writeRoomConfig swallows write errors: the stored list tells.
    return (readRoomConfig(t.cwd).pins ?? []).length === pins.length;
  };

  // Step groups (bin/ovr todo steps): a script's checklist as read-only agent TODOs.
  registerTodoGroupRoutes(app, {
    resolveSession: (src) => {
      const t = resolvePinTarget(src);
      if ('error' in t) return t;
      if (t.kind !== 'session') return { status: 400, error: 'ptyId, overlordId or sessionId required' };
      return { ovrId: t.ovrId, pins: t.pins };
    },
    savePins: (ovrId, pins) => { stateManager.setSessionPins(ovrId, pins); },
  });

  // Views (bin/ovr view): keyed panels in the session's right column.
  registerViewRoutes(app, {
    resolveSession: (src) => {
      const t = resolvePinTarget({ ptyId: src.ptyId, overlordId: src.overlordId, sessionId: src.sessionId });
      if ('error' in t) return t;
      if (t.kind !== 'session') return { status: 400, error: 'ptyId, overlordId or sessionId required' };
      const rec = sessionStore.getByOverlordId(t.ovrId);
      return { ovrId: t.ovrId, views: rec?.views, closedViews: rec?.closedViews };
    },
    saveViews: (ovrId, views, removed, closed) => stateManager.setSessionViews(ovrId, views, removed, closed),
    findMessageBlock: (ovrId, surfaceId) => stateManager.findMessageViewBlock(ovrId, surfaceId),
    resolveRoom: (src) => {
      const t = resolvePinTarget({ cwd: src.cwd, ptyId: src.ptyId, overlordId: src.overlordId, sessionId: src.sessionId, room: true });
      if ('error' in t) return t;
      if (t.kind !== 'room') return { status: 400, error: 'cwd, ptyId, overlordId or sessionId required' };
      return { cwd: t.cwd, answers: readRoomConfig(t.cwd).answers };
    },
    saveRoomAnswers: (cwd, answers) => stateManager.setRoomAnswers(cwd, answers),
    sessionName: (ovrId) => sessionStore.getByOverlordId(ovrId)?.proposedName,
  });

  registerPinRoutes(app, { resolve: resolvePinTarget, save: savePins });

  // Notes (bin/ovr note): the room's notes are its config `description`.
  registerAgentNoteRoutes(app, {
    resolve: (src) => {
      const t = resolvePinTarget(src);
      if ('error' in t) return t;
      return t.kind === 'room' ? { kind: 'room', cwd: t.cwd } : { kind: 'session', ovrId: t.ovrId };
    },
    read: (t) => (t.kind === 'room' ? readRoomConfig(t.cwd).description : sessionStore.getByOverlordId(t.ovrId)?.notes) ?? '',
    backup: (t, notes) => backupNotes(t.kind === 'room' ? `room-${slugForCwd(t.cwd)}` : `session-${t.ovrId}`, notes),
    write: (t, notes) => {
      if (t.kind === 'session') { sessionStore.patch(t.ovrId, { notes }); return true; }
      writeRoomConfig(t.cwd, { ...readRoomConfig(t.cwd), description: notes });
      // writeRoomConfig swallows write errors: the stored text tells.
      return readRoomConfig(t.cwd).description === notes;
    },
  });

  // Shared agent config: CLAUDE.md + .claude/skills for Codex and Antigravity.
  // GET ?cwd= reports one folder (linking it on demand when the toggle is on);
  // no cwd ⇒ global steps and every folder linked since boot.
  app.get('/api/shared-agent-config', (req, res) => {
    const enabled = isSharedAgentConfigEnabled(globalSettingsStore.get().sharedAgentConfig);
    const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
    if (cwd && !fs.existsSync(cwd)) { res.status(400).json({ error: 'cwd does not exist' }); return; }
    try {
      if (cwd && enabled && sharedAgentStatus(cwd).folders.length === 0 && req.query.link === '1') ensureFolderSharedConfig(cwd);
      res.json({ enabled, ...sharedAgentStatus(cwd || undefined) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Manual removal of the managed items in one folder. dryRun (default true) lists them.
  app.post('/api/shared-agent-config/unlink', express.json(), (req, res) => {
    const cwd = typeof req.body?.cwd === 'string' ? req.body.cwd : '';
    if (!cwd || !fs.existsSync(cwd)) { res.status(400).json({ error: 'cwd required' }); return; }
    try {
      res.json(unlinkFolder(cwd, req.body?.dryRun !== false));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Default agent rules — every new Claude session pulls them via a SessionStart
  // hook; Codex reads the managed block Overlord keeps in ~/.codex/AGENTS.md.
  // Which agent CLIs are installed (cached; `?refresh=1` looks again). Drives
  // the spawn dialog's "not installed" state and its Install button.
  app.get('/api/providers', (req, res) => {
    res.json(getProviderAvailability(req.query.refresh === '1' || req.query.refresh === 'true'));
  });

  app.get('/api/agent-instructions', (req, res) => {
    const provider = req.query.provider === 'codex' ? 'codex' : 'claude';
    res.type('text/plain').send(instructionsFor(provider));
  });
  app.put('/api/agent-instructions', express.text({ type: '*/*', limit: '64kb' }), (req, res) => {
    const text = typeof req.body === 'string' ? req.body.trim() : '';
    if (!text) { res.status(400).json({ error: 'text body required' }); return; }
    writeInstructions(text);
    res.json({ ok: true, codex: syncCodexAgentsMd(), antigravity: syncAntigravityRules() });
  });

  // Debug endpoint: clone a session
  app.post('/api/debug/clone', express.json(), (req, res) => {
    const sessionId = String(req.body?.sessionId ?? '');
    const session = stateManager.getSession(sessionId);
    if (!session) { res.status(404).json({ error: 'session not found' }); return; }
    const cloneName = String(req.body?.name ?? `Clone (test)`);
    const ptySessionId = `pty-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ovrId = stateManager.mintReservedOvrId(ptySessionId);
    stateManager.trackPendingPtySpawn(session.cwd);
    linkageTracker.trackCloneInfo(ptySessionId, { name: cloneName, originalSessionId: sessionId });
    try {
      ptyManager.spawn(ptySessionId, session.cwd, 80, 24, ['--resume', sessionId, '--fork-session', '--name', `${cloneName}___OVR:${ptySessionId}`]);
      // Reserve clone ovrId by child PID so the marker-dropped fork re-attaches
      // to this lineage (see wsHandler session:clone for the full rationale).
      const clonePid = ptyManager.getPid(ptySessionId);
      if (clonePid) stateManager.reserveOvrIdForPid(clonePid, ovrId);
      else ptyManager.once('pid-ready', (sid: string, p: number) => {
        if (sid === ptySessionId && p) stateManager.reserveOvrIdForPid(p, ovrId);
      });
      log('pty:started', 'PTY test clone', { sessionId: ptySessionId, sessionName: cloneName });
      res.json({ ok: true, ptySessionId, cloneName });
    } catch (err) {
      linkageTracker.dropCloneInfo(ptySessionId);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Debug endpoint: Jira title cache internals
  app.get('/api/debug/jira', (_req, res) => {
    res.json(getJiraCacheStats());
  });

  // Debug endpoint: sids owned by both an active and an archived record. Read
  // only — merging two records loses data either way, so repair stays manual.
  app.get('/api/debug/sid-collisions', (_req, res) => {
    const collisions = stateManager.findSidCollisions();
    res.json({ count: collisions.length, collisions });
  });

  // Debug endpoint: dump current state snapshot
  app.get('/api/debug/state', (_req, res) => {
    const snapshot = stateManager.getSnapshot();
    const sessions = snapshot.rooms.flatMap(r => r.sessions);
    res.json({
      sessionCount: sessions.length,
      sessions: sessions.map(s => ({
        sessionId: s.sessionId,
        name: s.proposedName ?? '',
        cwd: s.cwd,
        state: s.state,
        isWorker: s.isWorker,
        pid: s.pid,
        sessionType: s.sessionType,
        replacedBy: s.replacedBy,
        permissionMode: s.permissionMode,
        permissionModeLockedUntil: s.permissionModeLockedUntil,
        needsPermission: s.needsPermission,
        resumedFrom: s.resumedFrom,
        lastActivity: s.lastActivity,
        overlordId: s.overlordId,
        color: s.color,
      })),
      ovrToPty: Object.fromEntries(ovrToPty),
      ptyToOvr: Object.fromEntries(ptyToOvr),
      pendingPtyByPid: Object.fromEntries([...linkageTracker.byPid].map(([pid, entry]) => [pid, entry.ptySessionId])),
      pendingPtyByResumeId: Object.fromEntries([...linkageTracker.byResumeId].map(([id, entry]) => [id, entry.ptySessionId])),
      pendingClearSessions: stateManager.getPendingClearSessions(),
      bridgeSessions: Object.keys(stateManager.deriveBridgeRegistry()),
      bridgeConnected: Object.keys(stateManager.deriveBridgeRegistry()).map(id => ({ id: id.slice(0, 8), connected: bridgeManager.isConnected(id), pipeAddr: bridgeManager.getPipeAddr(id) })),
    });
  });

  // Recovery endpoint: scrub self-referential replacedBy on every active
  // OverlordSession. Such records are hidden forever by getSnapshot's
  // replacedBy filter. The boot loadAll scrub fixes them on restart;
  // this endpoint runs the same scrub live.
  // Force-complete a stuck /clear inFlight flag. Used when claude's auto-compact
  // overlapped a /clear inject and the replacement transcript never arrived,
  // freezing the activity feed. POST /api/debug/unstick-clear/:sessionId
  app.post('/api/debug/unstick-clear/:sessionId', (req, res) => {
    const { sessionId } = req.params;
    const cleared = stateManager.forceCompleteClear(sessionId);
    res.json({ sessionId, cleared });
  });

  app.post('/api/debug/heal-replaced-by', (_req, res) => {
    const result = scrubReplacedBy();
    res.json({ ...result, count: result.selfRef.length + result.orphanSuccessor.length });
  });

  // Debug endpoint: dump raw PTY buffer tail for a session (hex + stripped),
  // used to diagnose status-bar mode detection failures.
  app.get('/api/debug/pty-buffer/:sessionId', (req, res) => {
    const { sessionId } = req.params;
    const session = stateManager.getSession(sessionId);
    if (!session) { res.status(404).json({ error: 'session not found' }); return; }
    const ovrId = session.overlordId ?? sessionId;
    const bufKey = stateManager.isBridge(sessionId) ? ovrId : (ovrToPty.get(ovrId) ?? null);
    if (!bufKey) { res.status(404).json({ error: 'no pty buffer key' }); return; }
    const chunks = ptyOutputBuffer.get(bufKey);
    if (!chunks || chunks.length === 0) { res.json({ text: '', stripped: '', hex: '' }); return; }
    const raw = Buffer.concat(chunks.slice(-20)).toString('utf8');
    const stripped = raw
      .replace(/\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g, '')
      .replace(/\x1b\].*?(?:\x1b\\|\x07)/g, '')
      .replace(/\x1b[^[\]]/g, '')
      .replace(/\x1b/g, '')
      .replace(/[^\x20-\x7e\n\t\r]/g, (ch) => /\s/.test(ch) ? ' ' : '');
    // Locate last shift+tab sentinel and show 200 chars before it (both utf8 and hex)
    const re = /\(shift\+tab to cycle\)/gi;
    let lastIdx = -1;
    let m: RegExpExecArray | null;
    while ((m = re.exec(stripped)) !== null) lastIdx = m.index;
    const prefix = lastIdx >= 0 ? stripped.slice(Math.max(0, lastIdx - 200), lastIdx) : '';
    const rawPrefix = lastIdx >= 0 ? raw.slice(Math.max(0, raw.lastIndexOf('(shift+tab to cycle)') - 200), raw.lastIndexOf('(shift+tab to cycle)')) : '';
    const hex = Buffer.from(rawPrefix, 'utf8').toString('hex');
    res.json({
      strippedTail: stripped.slice(-400),
      sentinelFound: lastIdx >= 0,
      prefixBeforeSentinel: prefix,
      rawPrefixHex: hex,
      bufKey,
      permissionMode: session.permissionMode,
      locked: session.permissionModeLockedUntil,
    });
  });

  // Debug endpoint: PTY buffer stats (chunk count, total bytes, BSU marker positions).
  // Debug endpoint: exactly what terminal:replay would paint for this session.
  // Replay sends the serialized screen grid, so a blank terminal means this
  // returns an empty/trivial screen — this shows which, without guessing.
  app.get('/api/debug/replay/:sessionId', async (req, res) => {
    const { sessionId } = req.params;
    const session = stateManager.getSession(sessionId);
    if (!session) { res.status(404).json({ error: 'session not found' }); return; }
    const ovrId = session.overlordId ?? sessionId;
    const ptyId = ovrToPty.get(ovrId);
    const gridKey = ptyId ?? ovrId;
    const screen = await serializeGrid(gridKey);
    const gridText = readGridText(gridKey);
    const chunks = ptyOutputBuffer.get(gridKey) ?? [];
    res.json({
      ovrId,
      ptyId: ptyId ?? null,
      gridKey,
      sessionType: session.sessionType,
      state: session.state,
      screenBytes: screen?.length ?? 0,
      screenPreview: screen ? screen.slice(0, 400) : null,
      gridTextLength: gridText?.length ?? 0,
      gridTextPreview: gridText ? gridText.slice(-400) : null,
      bufferChunks: chunks.length,
      bufferBytes: chunks.reduce((n, c) => n + c.length, 0),
    });
  });

  // Diagnoses replay bloat: if chunks accumulate far past the last BSU, replay
  // sends a large blob and feels slow on reconnect.
  app.get('/api/debug/pty-stats/:sessionId', (req, res) => {
    const { sessionId } = req.params;
    const session = stateManager.getSession(sessionId);
    if (!session) { res.status(404).json({ error: 'session not found' }); return; }
    const ovrId = session.overlordId ?? sessionId;
    const bufKey = stateManager.isBridge(sessionId) ? ovrId : (ovrToPty.get(ovrId) ?? ovrId);
    const chunks = ptyOutputBuffer.get(bufKey);
    if (!chunks) { res.json({ bufKey, chunkCount: 0, totalBytes: 0, bsuCount: 0 }); return; }
    const bsuMarker = Buffer.from('\x1b[?2026h');
    const besuMarker = Buffer.from('\x1b[?2026l');
    let totalBytes = 0;
    let bsuCount = 0;
    let besuCount = 0;
    const chunkSizes: number[] = [];
    let lastBsuChunk = -1;
    let lastBsuByteOffset = -1;
    chunks.forEach((c, i) => {
      totalBytes += c.length;
      chunkSizes.push(c.length);
      if (c.indexOf(bsuMarker) >= 0) { bsuCount++; lastBsuChunk = i; lastBsuByteOffset = totalBytes; }
      if (c.indexOf(besuMarker) >= 0) besuCount++;
    });
    res.json({
      bufKey,
      sessionType: session.sessionType,
      state: session.state,
      chunkCount: chunks.length,
      totalBytes,
      bsuCount,
      besuCount,
      lastBsuChunkIndex: lastBsuChunk,
      chunksSinceLastBsu: lastBsuChunk >= 0 ? chunks.length - 1 - lastBsuChunk : chunks.length,
      bytesSinceLastBsu: lastBsuByteOffset >= 0 ? totalBytes - lastBsuByteOffset : totalBytes,
      minChunkSize: Math.min(...chunkSizes),
      maxChunkSize: Math.max(...chunkSizes),
      avgChunkSize: Math.round(totalBytes / chunks.length),
    });
  });

  // Debug endpoint: show stable ovrId → claudeId → ptyId identity mappings
  app.get('/api/debug/identity', (_req, res) => {
    const snapshot = stateManager.getSnapshot();
    const sessions = snapshot.rooms.flatMap(r => r.sessions);
    const identities = sessions.map(s => ({
      claudeId: s.sessionId.slice(0, 8),
      ovrId: (s as { overlordId?: string }).overlordId ?? '(none)',
      ptyId: (() => { const oId = (s as { overlordId?: string }).overlordId; return oId ? (ovrToPty.get(oId)?.slice(0, 12) ?? '(none)') : '(none)'; })(),
      name: s.proposedName ?? '',
      state: s.state,
      sessionType: s.sessionType ?? '',
    }));
    res.json({ identities, ovrToPty: Object.fromEntries([...ovrToPty].map(([k, v]) => [k, v.slice(0, 12)])), ptyToOvr: Object.fromEntries([...ptyToOvr].map(([k, v]) => [k.slice(0, 12), v])) });
  });

  /** Type `text` into a running session, by whatever way reaches its terminal. */
  const injectIntoSession = async (session: Session, text: string, raw = false): Promise<void> => {
    const { sessionId } = session;
    // Try bridge pipe first, then macOS Terminal.app, then ConPTY injection
    let injected = false;
    if (stateManager.isBridge(sessionId)) {
      injected = await injectViaPipe(sessionId, text);
      if (injected) console.log(`[approve] pipe inject done session=${sessionId}`);
    } else {
      // Overlord-spawned PTYs: write straight to node-pty stdin. CGEvent cannot
      // reach a node-pty child (no GUI terminal in its parent chain), so without
      // this the darwin branch below throws "not inside a known terminal app" and
      // permission / AskUserQuestion clicks silently do nothing.
      const ovrIdForPty = session.overlordId ?? sessionId;
      const ptyIdForWrite = ovrToPty.get(ovrIdForPty);
      if (ptyIdForWrite && ptyManager.has(ptyIdForWrite)) {
        const ptyId = ptyIdForWrite;
        const ptyWrite = (data: string): boolean => {
          try { return ptyManager.write(ptyId, data); } catch { return false; }
        };
        // raw, a control sequence that already carries its own Enter, or a
        // control-only payload (Esc / Ctrl+C — appending \r would turn Esc into
        // a meta-Enter chord in Ink) → single verbatim write. Everything else
        // goes through the text/\r split, because Ink treats an atomic
        // `text + \r` as a paste and swallows the submit.
        const verbatim = raw || text.endsWith('\r') || text.endsWith('\n')
          || /^[\x00-\x1f\x7f]+$/.test(text);
        if (verbatim) {
          injected = ptyWrite(text);
        } else {
          scheduleInject(
            ptyWrite,
            () => ptyManager.has(ptyId),
            () => { /* deferred failure — nothing left to fall back to from here */ },
            text,
            shouldUseExtraEnter(text),
            undefined,
            undefined,
            () => readGridText(ptyId),
            ptyId,
          );
          injected = true;
        }
        console.log(`[approve] pty inject ovr=${ovrIdForPty} ptyId=${ptyId} verbatim=${verbatim} ok=${injected}`);
      }
    }
    if (!injected && process.platform === 'darwin') {
      injected = await injectViaMac(session.pid, text, false);
      if (injected) console.log(`[approve] mac inject done pid=${session.pid}`);
    }
    if (!injected && process.platform !== 'darwin') {
      await injectText(session.pid, text, false, raw);
      console.log(`[approve] injectText done pid=${session.pid}`);
    }
  };

  // Respond to permission prompt for an external session
  app.post('/api/sessions/:sessionId/inject', express.json(), (req, res) => {
    void (async () => {
      const { sessionId } = req.params;
      const { text, raw } = req.body as { text?: string; raw?: boolean };
      if (!text) { res.status(400).json({ error: 'text required' }); return; }

      const session = stateManager.getSession(sessionId);
      if (!session) { res.status(404).json({ error: 'session not found' }); return; }

      console.log(`[approve] sessionId=${sessionId} pid=${session.pid} needsPermission=${session.needsPermission} raw=${raw} text=${JSON.stringify(text)}`);
      // /clear: wipe activity feed BEFORE injecting to avoid a race where the session
      // watcher fires markClosed() before we get back from await, making the guard skip.
      if (text.trimStart().startsWith('/clear')) {
        stateManager.clearActivityFeed(sessionId);
        const sess = stateManager.getSession(sessionId);
        if (sess) stateManager.markPendingClearReplacement(sessionId, sess.cwd);
      }
      try {
        await injectIntoSession(session, text, raw === true);
        // Proactively clear the flag so the UI updates immediately
        stateManager.setNeedsPermission(sessionId, false);
        res.json({ ok: true });
      } catch (err) {
        console.log(`[approve] error: ${String(err)}`);
        res.status(500).json({ error: String(err) });
      }
    })();
  });

  // Cycle permission mode (Shift+Tab) and immediately read screen to update chip
  app.post('/api/sessions/:sessionId/cycle-permission-mode', (req, res) => {
    void (async () => {
      const { sessionId } = req.params;
      const session = stateManager.getSession(sessionId);
      if (!session) { res.status(404).json({ error: 'session not found' }); return; }

      try {
        // Suppress the WAITING→WORKING promotion for the brief window during which the TUI
        // redraws its status bar in response to our injected shift+tab. Otherwise the chip
        // visibly flickers to WORKING on every click.
        stateManager.suppressPtyPromotion(sessionId, 1200);

        // Inject Shift+Tab to cycle the mode.
        // Prefer ptyManager.write for Overlord-spawned PTYs (CGEvent can't reach node-pty).
        const ovrIdForPty = session.overlordId ?? sessionId;
        const ptyIdForWrite = ovrToPty.get(ovrIdForPty);
        const ptyWrote = ptyIdForWrite ? ptyManager.write(ptyIdForWrite, '\x1b[Z') : false;
        console.log(`[cycle-perm] sid=${sessionId} ovr=${ovrIdForPty} ptyId=${ptyIdForWrite ?? '(none)'} ptyWrote=${ptyWrote} isBridge=${stateManager.isBridge(sessionId)} pid=${session.pid}`);
        if (!ptyWrote) {
          if (stateManager.isBridge(sessionId)) {
            await injectViaPipe(sessionId, '\x1b[Z');
          } else if (process.platform === 'darwin') {
            await injectViaMac(session.pid, '\x1b[Z', false);
          } else {
            await injectText(session.pid, '\x1b[Z', false, true);
          }
        }

        // Wait for the TUI to update, then read screen.
        // 500ms kept for correctness on the Windows readScreen path — sampling too early
        // returns the pre-click mode and setPermissionMode would overwrite the value the
        // async paths already wrote. Perceived click latency is unaffected because
        // ptyEvents / bridge buffer broadcast the new mode within ~50ms independently.
        await new Promise(r => setTimeout(r, 500));
        let text: string | null = null;
        const sess2 = stateManager.getSession(sessionId);
        const ovrId2 = sess2?.overlordId ?? sessionId;
        const bufKey = stateManager.isBridge(sessionId) ? ovrId2 : (ovrToPty.get(ovrId2) ?? null);
        if (bufKey) {
          const chunks = ptyOutputBuffer.get(bufKey);
          if (chunks && chunks.length > 0) {
            const raw = Buffer.concat(chunks.slice(-50)).toString('utf8');
            const stripped = raw
              .replace(/\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g, '')
              .replace(/\x1b\].*?(?:\x1b\\|\x07)/g, '')
              .replace(/\x1b[^[\]]/g, '')
              .replace(/\x1b/g, '')
              .replace(/[^\x20-\x7e\n\t\r]/g, (ch) => /\s/.test(ch) ? ' ' : '');
            text = stripped.split('\n').map(line => {
              const parts = line.split('\r');
              for (let i = parts.length - 1; i >= 0; i--) {
                if (parts[i].trim()) return parts[i];
              }
              return parts[parts.length - 1];
            }).join('\n').trim() || null;
          }
        } else {
          const { readScreen } = await import('../pty/consoleInjector.js');
          text = await readScreen(session.pid);
        }

        // Detect new mode from screen text (supports unknown/custom modes via status-bar sentinel).
        let newMode: string | undefined;
        if (text) {
          const { sentinelFound, mode } = detectModeFromText(text);
          if (sentinelFound && mode) newMode = mode;
        }

        // Fallback: if the screen read missed the sentinel (Claude was mid-compute and
        // the status bar isn't rendered), predict the next mode from the known Claude CLI
        // cycle order so the chip reflects the click immediately. The next PTY-detected
        // status bar will correct any drift.
        if (newMode === undefined) {
          const current = stateManager.getSession(sessionId)?.permissionMode;
          newMode =
            current === 'default' ? 'acceptEdits' :
            current === 'acceptEdits' ? 'plan' :
            current === 'plan' ? 'default' :
            current === 'bypassPermissions' ? 'acceptEdits' :
            'default';
        }

        stateManager.setPermissionMode(sessionId, newMode);

        res.json({ ok: true, mode: stateManager.getSession(sessionId)?.permissionMode });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    })();
  });

  // Kill the process for a session
  app.post('/api/sessions/:sessionId/kill-process', (req, res) => {
    const { sessionId } = req.params;
    const session = stateManager.getSession(sessionId);
    if (!session) { res.status(404).json({ error: 'Session not found' }); return; }
    try {
      // Whole subtree — MCP servers sit 2–3 levels below Claude.
      killProcessTree(session.pid);
      const killedName = session.proposedName ?? sessionId.slice(0, 8);
      log('session:killed', 'Process killed', { sessionId, sessionName: killedName, extra: 'PID ' + session.pid });
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Kill failed' });
    }
  });

  // Delete a session: removes it from state AND kills its process tree
  // (Claude + every MCP server below it), for every session type.
  app.delete('/api/sessions/:sessionId', (req, res) => {
    const { sessionId } = req.params;
    const session = stateManager.getSession(sessionId);
    if (!session) { res.status(404).json({ error: 'Session not found' }); return; }
    deleteSession(sessionId, session.pid, 'session:delete (REST)');
    res.json({ ok: true });
  });

  // Set the review marker. body: { review: 'read' | null }
  //   'read' — silences the pulsing WAITING bubble; auto-clears on the next turn
  //   null   — clears the marker
  app.post('/api/sessions/:sessionId/review', express.json(), (req, res) => {
    const { sessionId } = req.params;
    const raw = (req.body ?? {}) as { review?: unknown };
    const review = raw.review;
    if (review != null && review !== 'read') {
      res.status(400).json({ error: "review must be 'read' or null" });
      return;
    }
    const next = stateManager.setReviewByUser(sessionId, review ?? undefined);
    if (next === null) { res.status(404).json({ error: 'session not found or closed' }); return; }
    res.json(next);
  });

  /** @deprecated Use POST /review. Kept as a thin 'read' toggle for older clients. */
  app.post('/api/sessions/:sessionId/ack', (req, res) => {
    const { sessionId } = req.params;
    const next = stateManager.toggleReadByUser(sessionId);
    if (next === null) { res.status(404).json({ error: 'session not found or closed' }); return; }
    res.json(next);
  });

  // Validate a Jira key against the configured project allowlist — prevents
  // arbitrary strings being written to disk via the jira-keys endpoints.
  // Returns an error string, or null when the key is acceptable.
  function validateJiraKey(key: string): string | null {
    const raw = globalSettingsStore.get().jiraProjects;
    if (!raw) return 'JIRA project allowlist not configured';
    const tokens = raw.split(',').map(s => s.trim().toUpperCase()).filter(s => /^[A-Z][A-Z0-9]{1,9}$/.test(s));
    if (tokens.length === 0) return 'JIRA project allowlist not configured';
    const re = new RegExp(String.raw`^(${tokens.join('|')})-(\d{1,6})$`);
    return re.test(key) ? null : 'Invalid JIRA key';
  }

  // Dismiss a Jira ticket chip — drops the key from the session and remembers
  // it under jiraKeysDismissed so the next transcript scan won't re-add it.
  app.delete('/api/sessions/:sessionId/jira-keys/:key', (req, res) => {
    const { sessionId, key } = req.params;
    const invalid = validateJiraKey(key);
    if (invalid) { res.status(400).json({ error: invalid }); return; }
    const ok = stateManager.dismissJiraKey(sessionId, key);
    if (!ok) { res.status(404).json({ error: 'Session not found' }); return; }
    res.json({ ok: true });
  });

  // Pin a Jira ticket the user clicked `+` on in the conversation feed. The
  // transcript scanner only reads user-authored text, so this is the only way
  // to adopt a key the assistant mentioned. Also clears an earlier dismissal.
  app.post('/api/sessions/:sessionId/jira-keys/:key', (req, res) => {
    const { sessionId, key } = req.params;
    const invalid = validateJiraKey(key);
    if (invalid) { res.status(400).json({ error: invalid }); return; }
    const ok = stateManager.pinJiraKey(sessionId, key);
    if (!ok) { res.status(404).json({ error: 'Session not found' }); return; }
    res.json({ ok: true });
  });

  // Ticket order from the context column's ↑/↓ — keys in the user's order.
  app.put('/api/sessions/:sessionId/ticket-order', express.json(), (req, res) => {
    const keys = (req.body as { keys?: unknown } | undefined)?.keys;
    if (!Array.isArray(keys) || keys.length > TICKET_ORDER_MAX || !keys.every(k => typeof k === 'string')) {
      res.status(400).json({ error: `keys must be an array of at most ${TICKET_ORDER_MAX} Jira keys` }); return;
    }
    for (const k of keys as string[]) {
      const invalid = validateJiraKey(k);
      if (invalid) { res.status(400).json({ error: `${invalid}: ${k}` }); return; }
    }
    const ok = stateManager.setTicketOrder(req.params.sessionId, keys as string[]);
    if (!ok) { res.status(404).json({ error: 'Session not found' }); return; }
    res.json({ ok: true });
  });

  // PR refs travel in the JSON body, not the path: `owner/repo#number` contains
  // both `/` and `#`, which no amount of encoding makes pleasant in a path param.
  // splitPrRef is the validation gate — nothing unparsed reaches a stored record.
  function readPrRef(body: unknown): string | null {
    const ref = (body as { ref?: unknown } | undefined)?.ref;
    if (typeof ref !== 'string') return null;
    return splitPrRef(ref) ? ref.trim() : null;
  }

  // Pin a PR the user clicked `+` on in the conversation feed. Autodetection
  // already covers PRs mentioned in the tail window; this adopts one explicitly
  // and clears any earlier dismissal.
  app.post('/api/sessions/:sessionId/pr-refs', express.json(), (req, res) => {
    const ref = readPrRef(req.body);
    if (!ref) { res.status(400).json({ error: 'Invalid PR ref — expected owner/repo#number' }); return; }
    const ok = stateManager.pinPr(req.params.sessionId, ref);
    if (!ok) { res.status(404).json({ error: 'Session not found' }); return; }
    res.json({ ok: true });
  });

  // Dismiss a PR chip — drops the ref and blocklists it so the scanner can't
  // re-add it on the next transcript read.
  app.delete('/api/sessions/:sessionId/pr-refs', express.json(), (req, res) => {
    const ref = readPrRef(req.body);
    if (!ref) { res.status(400).json({ error: 'Invalid PR ref — expected owner/repo#number' }); return; }
    const ok = stateManager.dismissPr(req.params.sessionId, ref);
    if (!ok) { res.status(404).json({ error: 'Session not found' }); return; }
    res.json({ ok: true });
  });

  // "Check now" for the Detail panel's ticket + PR chips. Both metadata caches
  // are TTL'd (1h/5m Jira, 15m open PRs) — this drops this session's entries so
  // the next snapshot tick refetches them.
  app.post('/api/sessions/:sessionId/refresh-meta', (req, res) => {
    const counts = stateManager.refreshSessionMeta(req.params.sessionId);
    if (!counts) { res.status(404).json({ error: 'Session not found' }); return; }
    res.json({ ok: true, ...counts });
  });

  // On-demand ScheduleWakeup history for the Detail panel (newest first, max 10).
  // Deliberately NOT in the WS snapshot — fetched lazily when the user expands
  // the wakeups stats row. The snapshot carries only the scheduledWakeupAt scalar.
  app.get('/api/sessions/:sessionId/scheduled-wakeups', (req, res) => {
    const { sessionId } = req.params;
    const session = stateManager.getSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    if (!session.transcriptPath) {
      res.json({ wakeups: [] });
      return;
    }
    res.json({ wakeups: readScheduledWakeups(session.transcriptPath) });
  });

  // Screen buffer endpoint: reads the console screen buffer of a session's process.
  // For bridge sessions, returns the last portion of the pipe output buffer (ANSI-stripped).
  app.get('/api/sessions/:sessionId/screen', async (req, res) => {
    const { sessionId } = req.params;
    const session = stateManager.getSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    if (session.state === 'closed') {
      res.status(400).json({ error: 'Session is closed' });
      return;
    }
    // Prefer the headless VT grid (real rendered screen). Keyed by sessionId for
    // bridge, by ptyId/ovrId for embedded. Falls back below if no grid yet.
    const ovrId = session.overlordId ?? sessionId;
    const gridKey = stateManager.isBridge(sessionId) ? sessionId : (ovrToPty.get(ovrId) ?? ovrId);
    const gridText = readGridText(gridKey) ?? (gridKey !== ovrId ? readGridText(ovrId) : null);
    if (gridText) {
      res.json({ text: gridText, sessionId });
      return;
    }
    // Bridge sessions: serve from ptyOutputBuffer (ANSI-stripped) as fallback
    if (stateManager.isBridge(sessionId)) {
      const chunks = ptyOutputBuffer.get(sessionId);
      if (!chunks || chunks.length === 0) {
        res.json({ text: '', sessionId });
        return;
      }
      const raw = Buffer.concat(chunks.slice(-50)).toString('utf8');
      // Strip ANSI and process carriage returns
      const stripped = raw
        .replace(/\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g, '')
        .replace(/\x1b\].*?(?:\x1b\\|\x07)/g, '')
        .replace(/\x1b[^[\]]/g, '')
        .replace(/\x1b/g, '')
        .replace(/[^\x20-\x7e\n\t\r]/g, (ch) => /\s/.test(ch) ? ' ' : '');
      const text = stripped.split('\n').map(line => {
        const parts = line.split('\r');
        for (let i = parts.length - 1; i >= 0; i--) {
          if (parts[i].trim()) return parts[i];
        }
        return parts[parts.length - 1];
      }).join('\n').trim();
      res.json({ text, sessionId });
      return;
    }
    try {
      const { readScreen } = await import('../pty/consoleInjector.js');
      const text = await readScreen(session.pid);
      res.json({ text: text ?? '', pid: session.pid, sessionId });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Room config for a room (scoped by cwd). Stores per-room settings like the session prefix.
  app.get('/api/room-config', (req, res) => {
    const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
    if (!cwd) { res.status(400).json({ error: 'cwd required' }); return; }
    if (!stateManager.isKnownRoomCwd(cwd)) { res.status(404).json({ error: 'unknown cwd' }); return; }
    // The pinned answers' texts have their own route.
    const { answers: _answers, ...config } = readRoomConfig(cwd);
    res.json(config);
  });

  app.post('/api/notes', express.json(), (req, res) => {
    const { cwd, name } = (req.body ?? {}) as { cwd?: unknown; name?: unknown };
    if (typeof cwd !== 'string' || !cwd) return res.status(400).json({ error: 'cwd required' });
    if (name !== undefined && typeof name !== 'string') return res.status(400).json({ error: 'name must be a string' });
    const noteId = `note-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    stateManager.addNoteSession(noteId, cwd, name?.trim() || undefined);
    log('session:created', 'Notepad created', { sessionId: noteId, sessionName: name || 'note' });
    res.json({ sessionId: noteId });
  });

  app.get('/api/notes/:id', (req, res) => {
    const { id } = req.params;
    if (!isNoteId(id)) return res.status(400).json({ error: 'invalid note id' });
    res.json(noteStore.load(id));
  });

  app.put('/api/notes/:id', express.json({ limit: '1mb' }), (req, res) => {
    const { id } = req.params;
    if (!isNoteId(id)) return res.status(400).json({ error: 'invalid note id' });
    if (stateManager.getSession(id)?.sessionType !== 'note') return res.status(404).json({ error: 'unknown note' });
    const content = (req.body ?? {}).content;
    if (typeof content !== 'string') return res.status(400).json({ error: 'content (string) required' });
    try {
      const result = noteStore.save(id, content);
      stateManager.touchNote(id, notePreview(content));
      res.json(result);
    } catch (err) {
      res.status(413).json({ error: (err as Error).message });
    }
  });

  app.post('/api/room-config', express.json(), (req, res) => {
    const { cwd, prefix, description, lastMode, lastProvider, hidden } = (req.body ?? {}) as { cwd?: string; prefix?: string; description?: string; lastMode?: string; lastProvider?: string; hidden?: boolean };
    if (!cwd || typeof cwd !== 'string') { res.status(400).json({ error: 'cwd required' }); return; }
    if (prefix !== undefined && typeof prefix !== 'string') { res.status(400).json({ error: 'prefix must be a string' }); return; }
    if (description !== undefined && typeof description !== 'string') { res.status(400).json({ error: 'description must be a string' }); return; }
    if (hidden !== undefined && typeof hidden !== 'boolean') { res.status(400).json({ error: 'hidden must be a boolean' }); return; }
    const validModes = ['embedded', 'bridge', 'plain', 'raw', 'note'] as const;
    const validProviders = ['claude', 'opencode', 'codex', 'antigravity'] as const;
    if (lastMode !== undefined && !validModes.includes(lastMode as typeof validModes[number])) {
      res.status(400).json({ error: 'lastMode must be embedded|bridge|plain|raw|note' });
      return;
    }
    if (lastProvider !== undefined && !validProviders.includes(lastProvider as typeof validProviders[number])) {
      res.status(400).json({ error: 'lastProvider must be claude|opencode|codex' });
      return;
    }
    if (!stateManager.isKnownRoomCwd(cwd)) { res.status(404).json({ error: 'unknown cwd' }); return; }
    const current = readRoomConfig(cwd);
    writeRoomConfig(cwd, {
      ...current,
      prefix: prefix !== undefined ? prefix : current.prefix,
      description: description !== undefined ? description : current.description,
      lastMode: lastMode !== undefined ? (lastMode as typeof validModes[number]) : current.lastMode,
      lastProvider: lastProvider !== undefined ? (lastProvider as typeof validProviders[number]) : current.lastProvider,
      hidden: hidden !== undefined ? (hidden || undefined) : current.hidden,
    });
    if (hidden !== undefined) stateManager.roomConfigChanged();
    res.json({ ok: true });
  });

  // Brain context for a room (scoped by cwd). All brain fields are cwd-derived, so the
  // endpoint lives at the room level. Only known-room cwds are allowed to prevent probing.
  app.get('/api/brain', (req, res) => {
    const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
    if (!cwd) { res.status(400).json({ error: 'cwd required' }); return; }
    if (!stateManager.isKnownRoomCwd(cwd)) { res.status(404).json({ error: 'unknown cwd' }); return; }
    try {
      const context = getBrainContext(cwd);
      res.json(context);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Brain: read a single file referenced by the context (CLAUDE.md, memory file, etc.).
  // Only allows files inside ~/.claude/ or under a known room's cwd — no arbitrary reads.
  app.get('/api/brain/file', (req, res) => {
    const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
    const filePath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!cwd) { res.status(400).json({ error: 'cwd required' }); return; }
    if (!filePath) { res.status(400).json({ error: 'path required' }); return; }
    if (!stateManager.isKnownRoomCwd(cwd)) { res.status(404).json({ error: 'unknown cwd' }); return; }
    const resolved = resolve(filePath);
    if (!isInBrainScope(resolved, cwd)) { res.status(403).json({ error: 'path outside allowed scope' }); return; }
    try {
      if (!fs.existsSync(resolved)) { res.status(404).json({ error: 'file not found' }); return; }
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) { res.status(400).json({ error: 'not a file' }); return; }
      const raw = fs.readFileSync(resolved, 'utf-8');
      const lines = raw.split('\n');
      const LINE_CAP = 500;
      const truncated = lines.length > LINE_CAP;
      const content = truncated ? lines.slice(0, LINE_CAP).join('\n') : raw;
      res.json({ path: resolved, content, totalLines: lines.length, truncated });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Brain: write a single editable file (CLAUDE.md or memory/*.md) back to disk.
  // Scope mirrors GET /api/brain/file, then narrows further to editable file types.
  app.put('/api/brain/file', express.json({ limit: '1mb' }), (req, res) => {
    const { cwd, path: filePath, content } = (req.body ?? {}) as { cwd?: string; path?: string; content?: string };
    if (!cwd || typeof cwd !== 'string') { res.status(400).json({ error: 'cwd required' }); return; }
    if (!filePath || typeof filePath !== 'string') { res.status(400).json({ error: 'path required' }); return; }
    if (typeof content !== 'string') { res.status(400).json({ error: 'content must be a string' }); return; }
    if (!stateManager.isKnownRoomCwd(cwd)) { res.status(404).json({ error: 'unknown cwd' }); return; }
    const resolved = resolve(filePath);
    if (!isInBrainScope(resolved, cwd)) { res.status(403).json({ error: 'path outside allowed scope' }); return; }
    const isClaudeMd = basename(resolved) === 'CLAUDE.md';
    if (!isClaudeMd && !isMemoryFilePath(resolved) && !isSkillOrAgentFilePath(resolved, cwd)) {
      res.status(403).json({ error: 'path type not editable' });
      return;
    }
    try {
      if (fs.existsSync(resolved)) {
        const stat = fs.statSync(resolved);
        if (!stat.isFile()) { res.status(400).json({ error: 'not a file' }); return; }
      }
      fs.writeFileSync(resolved, content, 'utf-8');
      invalidateBrainCache(cwd);
      const totalLines = content.length === 0 ? 0 : content.split('\n').length;
      res.json({ ok: true, path: resolved, totalLines });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Brain: delete a single memory file and drop its pointer line from MEMORY.md.
  // Narrower than PUT — memory/*.md only. CLAUDE.md and the MEMORY.md index itself are never
  // deletable, so a stray click can't wipe the identity file or orphan every remaining entry.
  app.delete('/api/brain/file', express.json({ limit: '64kb' }), (req, res) => {
    const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : (req.body?.cwd as string | undefined) ?? '';
    const filePath = typeof req.query.path === 'string' ? req.query.path : (req.body?.path as string | undefined) ?? '';
    if (!cwd) { res.status(400).json({ error: 'cwd required' }); return; }
    if (!filePath) { res.status(400).json({ error: 'path required' }); return; }
    if (!stateManager.isKnownRoomCwd(cwd)) { res.status(404).json({ error: 'unknown cwd' }); return; }
    const resolved = resolve(filePath);
    if (!isInBrainScope(resolved, cwd)) { res.status(403).json({ error: 'path outside allowed scope' }); return; }
    const isMemory = isMemoryFilePath(resolved);
    if (!isMemory && !isSkillOrAgentFilePath(resolved, cwd)) { res.status(403).json({ error: 'only memory, skill and agent files are deletable' }); return; }
    const name = basename(resolved);
    if (name === 'MEMORY.md' || name === 'CLAUDE.md') {
      res.status(403).json({ error: `${name} is not deletable` });
      return;
    }
    try {
      if (!fs.existsSync(resolved)) { res.status(404).json({ error: 'file not found' }); return; }
      if (!fs.statSync(resolved).isFile()) { res.status(400).json({ error: 'not a file' }); return; }
      fs.unlinkSync(resolved);
      if (!isMemory) {
        // A skill's folder goes too once SKILL.md was its last file.
        if (basename(resolved) === 'SKILL.md') {
          try { fs.rmdirSync(dirname(resolved)); } catch { /* not empty — keep it */ }
        }
        invalidateBrainCache(cwd);
        log('info', `brain: deleted ${resolved}`);
        res.json({ ok: true, path: resolved, indexUpdated: false });
        return;
      }

      // Prune the index in the same request — a leftover pointer line would keep listing an
      // entry whose file 404s on expand.
      const memDir = dirname(resolved);
      const indexPath = join(memDir, 'MEMORY.md');
      let indexUpdated = false;
      if (fs.existsSync(indexPath)) {
        const pruned = pruneMemoryIndex(fs.readFileSync(indexPath, 'utf-8'), memDir, resolved);
        if (pruned !== null) { fs.writeFileSync(indexPath, pruned, 'utf-8'); indexUpdated = true; }
      }
      invalidateBrainCache(cwd);
      log('info', `brain: deleted memory ${resolved}`, { extra: `indexUpdated=${indexUpdated}` });
      res.json({ ok: true, path: resolved, indexUpdated });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Brain: create a new file (memory note, skill, agent, project CLAUDE.md) from a template.
  // The server builds the path from kind/scope/name — the client never sends one — and
  // never overwrites: an existing file is a 409.
  app.post('/api/brain/new', express.json({ limit: '64kb' }), (req, res) => {
    const body = (req.body ?? {}) as { cwd?: unknown; kind?: unknown; scope?: unknown; name?: unknown; description?: unknown; memoryType?: unknown };
    const cwd = typeof body.cwd === 'string' ? body.cwd : '';
    if (!cwd) { res.status(400).json({ error: 'cwd required' }); return; }
    if (!stateManager.isKnownRoomCwd(cwd)) { res.status(404).json({ error: 'unknown cwd' }); return; }
    const kind = body.kind;
    if (kind !== 'memory' && kind !== 'skill' && kind !== 'agent' && kind !== 'identity') {
      res.status(400).json({ error: 'kind must be memory, skill, agent or identity' }); return;
    }
    const memoryDir = projectMemoryDir(cwd);
    const plan = planBrainNewFile({
      cwd,
      kind,
      scope: body.scope === 'user' ? 'user' : 'project',
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' ? body.description : '',
      memoryType: typeof body.memoryType === 'string' ? body.memoryType : undefined,
      memoryDir,
    });
    if ('error' in plan) { res.status(400).json({ error: plan.error }); return; }
    const resolved = resolve(plan.path);
    if (!isInBrainScope(resolved, cwd)) { res.status(403).json({ error: 'path outside allowed scope' }); return; }
    try {
      fs.mkdirSync(dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, plan.content, { encoding: 'utf-8', flag: 'wx' });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') { res.status(409).json({ error: `${basename(resolved)} already exists`, path: resolved }); return; }
      res.status(500).json({ error: (err as Error).message }); return;
    }
    if (plan.indexLine) {
      const indexPath = join(memoryDir, 'MEMORY.md');
      try {
        const current = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf-8') : null;
        fs.writeFileSync(indexPath, appendMemoryIndex(current, plan.indexLine), 'utf-8');
      } catch (err) {
        log('info', `brain: index append failed for ${resolved}`, { extra: (err as Error).message });
      }
    }
    invalidateBrainCache(cwd);
    log('info', `brain: created ${kind} ${resolved}`);
    res.json({ ok: true, path: resolved });
  });

  // Inline file editor endpoints
  app.get('/api/file', (req, res) => {
    const guarded = guardPath(req.query.path, res);
    if (!guarded) return;
    const filePath = guarded;
    if (!fs.existsSync(filePath)) { res.status(404).json({ error: 'not found' }); return; }
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      let writable = false;
      try { fs.accessSync(filePath, fs.constants.W_OK); writable = true; } catch { /* read-only */ }
      // mtime lets the diff viewer say whether the surrounding context it is
      // showing is the file as of the edit, or as of now.
      let mtimeMs: number | undefined;
      try { mtimeMs = fs.statSync(filePath).mtimeMs; } catch { /* best effort */ }
      res.json({ content, writable, mtimeMs });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Raw binary serving for the inline file viewer — image types only.
  app.get('/api/file-raw', (req, res) => {
    const guarded = guardPath(req.query.path, res);
    if (!guarded) return;
    const filePath = guarded;
    const mime = IMAGE_MIME[extname(filePath).slice(1).toLowerCase()];
    if (!mime) { res.status(415).json({ error: 'unsupported type' }); return; }
    if (!fs.existsSync(filePath)) { res.status(404).json({ error: 'not found' }); return; }
    try {
      res.setHeader('Content-Type', mime);
      // An SVG opened directly would run its <script> in this origin, which
      // holds the spawn/inject APIs. Sandbox it; <img> rendering is unaffected.
      res.setHeader('Content-Security-Policy', 'sandbox');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(fs.readFileSync(filePath));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Room file browser. Every route re-checks the room and the file itself
  // (see roomFiles.ts) — the tree is a view, not the access control.
  // A worktree a session created counts as a room folder here.
  const roomCwdOf = (raw: unknown, res: express.Response): string | null => {
    if (typeof raw !== 'string' || !raw
      || !(stateManager.isKnownRoomCwd(raw) || stateManager.listSessionWorktreePaths().includes(raw))) {
      res.status(403).json({ error: 'not a room' });
      return null;
    }
    return guardPath(raw, res);
  };

  // Commit identity git resolves in the room (local config, includeIf, or
  // global), plus which config file supplied it. Read on demand, never polled.
  app.get('/api/room-git-identity', async (req, res) => {
    const cwd = roomCwdOf(req.query.cwd, res);
    if (!cwd) return;
    const read = (key: string) => new Promise<{ value: string; origin: string } | null>((done) => {
      execFile('git', ['-C', cwd, 'config', '--show-origin', '--get', key], { timeout: 3000 }, (err, out) => {
        if (err) return done(null);
        const line = out.trimEnd();
        const tab = line.indexOf('\t');
        if (tab < 0) return done(null);
        const origin = line.slice(0, tab).replace(/^file:/, '');
        done({ value: line.slice(tab + 1), origin: origin.startsWith(os.homedir()) ? '~' + origin.slice(os.homedir().length) : origin });
      });
    });
    const isRepo = await new Promise<boolean>((done) => {
      execFile('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'], { timeout: 3000 }, (err) => done(!err));
    });
    if (!isRepo) return res.json({ git: false });
    const [name, email] = await Promise.all([read('user.name'), read('user.email')]);
    res.json({ git: true, name, email });
  });

  app.get('/api/room-files', async (req, res) => {
    const cwd = roomCwdOf(req.query.cwd, res);
    if (!cwd) return;
    try {
      res.json(await listRoomFiles(cwd));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/room-file', async (req, res) => {
    const cwd = roomCwdOf(req.query.cwd, res);
    if (!cwd) return;
    const verdict = await checkRoomFile(cwd, req.query.path);
    if (!verdict.ok) { res.status(verdict.status).json({ error: verdict.reason }); return; }
    try {
      const read = readRoomFileText(verdict.abs);
      if (!read.ok) { res.status(read.status).json({ error: read.reason }); return; }
      let writable = false;
      try { fs.accessSync(verdict.abs, fs.constants.W_OK); writable = true; } catch { /* read-only */ }
      res.json({ content: read.content, writable, mtimeMs: fs.statSync(verdict.abs).mtimeMs });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/room-file-diff', async (req, res) => {
    const cwd = roomCwdOf(req.query.cwd, res);
    if (!cwd) return;
    const scope = req.query.scope;
    if (scope !== 'head' && scope !== 'pr') { res.status(400).json({ error: 'scope must be head or pr' }); return; }
    try {
      const diff = await readRoomFileDiff(cwd, req.query.path, scope);
      if (!diff.ok) { res.status(diff.status).json({ error: diff.reason }); return; }
      const { ok: _ok, ...body } = diff;
      res.json(body);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/room-file-raw', async (req, res) => {
    const cwd = roomCwdOf(req.query.cwd, res);
    if (!cwd) return;
    const verdict = await checkRoomFile(cwd, req.query.path);
    if (!verdict.ok) { res.status(verdict.status).json({ error: verdict.reason }); return; }
    const mime = IMAGE_MIME[extname(verdict.abs).slice(1).toLowerCase()];
    if (!mime) { res.status(415).json({ error: 'unsupported type' }); return; }
    try {
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Security-Policy', 'sandbox');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(await fs.promises.readFile(verdict.abs));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.put('/api/room-file', express.json({ limit: '3mb' }), async (req, res) => {
    const { cwd: rawCwd, path: rel, content } = (req.body ?? {}) as { cwd?: unknown; path?: unknown; content?: unknown };
    const cwd = roomCwdOf(rawCwd, res);
    if (!cwd) return;
    const valid = validateRoomFileContent(content);
    if (!valid.ok) { res.status(valid.status).json({ error: valid.reason }); return; }
    const verdict = await checkRoomFile(cwd, rel);
    if (!verdict.ok) { res.status(verdict.status).json({ error: verdict.reason }); return; }
    try { fs.accessSync(verdict.abs, fs.constants.W_OK); } catch { res.status(403).json({ error: 'not writable' }); return; }
    try {
      await fs.promises.writeFile(verdict.abs, content as string, 'utf8');
      invalidateRoomFiles(cwd);
      res.status(204).send();
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // New empty file in the room tree (parents made as needed, never overwrites).
  app.post('/api/room-file', express.json(), async (req, res) => {
    const { cwd: rawCwd, path: rel } = (req.body ?? {}) as { cwd?: unknown; path?: unknown };
    const cwd = roomCwdOf(rawCwd, res);
    if (!cwd) return;
    try {
      const made = await createRoomFile(cwd, rel);
      if (!made.ok) { res.status(made.status).json({ error: made.reason }); return; }
      res.status(201).json({ path: made.rel, abs: made.abs, hidden: made.hidden });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.put('/api/file', express.json({ limit: '10mb' }), (req, res) => {
    const { path: rawPath, content } = req.body as { path: string; content: string };
    if (typeof content !== 'string') { res.status(400).json({ error: 'path and content required' }); return; }
    const filePath = guardPath(rawPath, res);
    if (!filePath) return;
    try { fs.accessSync(filePath, fs.constants.W_OK); } catch { res.status(403).json({ error: 'not writable' }); return; }
    try {
      fs.writeFileSync(filePath, content, 'utf8');
      res.status(204).send();
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Open file endpoint: opens a file path in a JetBrains IDE (Windows) or default system editor
  app.post('/api/open-file', express.json(), (req, res) => {
    const { path: rawPath, ideName } = req.body as { path: string; ideName?: string };
    const filePath = guardPath(rawPath, res);
    if (!filePath) return;
    // execFile, not exec: the path reaches the launcher as an argv entry, so a
    // quote or `;` in a filename can no longer close the shell string and run.
    let file: string;
    let args: string[];
    if (process.platform === 'win32') {
      const ideCmd = (() => {
        const name = (ideName ?? '').toLowerCase();
        if (name.includes('pycharm')) return 'pycharm';
        if (name.includes('webstorm')) return 'webstorm';
        return 'idea';
      })();
      const toolboxScripts = join(process.env.LOCALAPPDATA ?? '', 'JetBrains', 'Toolbox', 'scripts');
      const scriptPath = join(toolboxScripts, `${ideCmd}.cmd`);
      const launcher = fs.existsSync(scriptPath) ? scriptPath : ideCmd;
      // `.cmd` launchers need cmd.exe, but going through `shell: true` would
      // re-join argv into one string and undo the point of execFile. Invoking
      // cmd.exe directly keeps the path as its own argument.
      file = 'cmd.exe';
      args = ['/c', launcher, filePath];
    } else if (process.platform === 'darwin') {
      file = 'open';
      args = [filePath];
    } else {
      file = 'xdg-open';
      args = [filePath];
    }
    execFile(file, args, (err) => {
      if (err) res.status(500).json({ error: err.message });
      else res.json({ ok: true });
    });
  });

  // Where a path from the chat feed actually lives — absolute, `~/`, or
  // relative to the room / its git root / $HOME / other rooms. Called on hover,
  // never per render; git roots are cached per cwd.
  const gitRootCache = new Map<string, string | null>();
  const gitRootOf = (cwd: string) => new Promise<string | null>((done) => {
    if (gitRootCache.has(cwd)) return done(gitRootCache.get(cwd)!);
    execFile('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 3000 }, (err, out) => {
      const root = err ? null : out.trim() || null;
      gitRootCache.set(cwd, root);
      done(root);
    });
  });
  app.post('/api/resolve-path', express.json(), async (req, res) => {
    const { path: rawPath, cwd: rawCwd } = req.body as { path?: unknown; cwd?: unknown };
    if (typeof rawPath !== 'string' || !rawPath.trim()) { res.status(400).json({ error: 'path required' }); return; }
    const cwd = typeof rawCwd === 'string' && stateManager.isKnownRoomCwd(rawCwd) ? rawCwd : undefined;
    const gitRoot = cwd ? await gitRootOf(cwd) : null;
    const candidates = resolvePathCandidates(rawPath, {
      cwd,
      gitRoot,
      otherRooms: stateManager.listKnownRoomCwds().sort(),
    });
    // "Show in Files" only for what the room's tree actually lists — the same
    // gate the tree's own file routes use (gitignored / hidden files are out).
    await Promise.all(candidates.map(async (c) => {
      if (!c.room || c.kind !== 'file') return;
      const verdict = await checkRoomFile(c.room.cwd, c.room.rel);
      c.room.inTree = verdict.ok;
      if (!verdict.ok) c.room.reason = verdict.reason;
    }));
    res.json({ candidates, home: os.homedir() });
  });

  // Reveal a file or folder in the OS file manager (Finder: selected in its
  // folder). Unguarded on purpose: it reads nothing, only points Finder at it.
  // `open: true` on a directory opens it as a window instead of selecting it;
  // on an .html/.htm file it opens the page in the default browser.
  app.post('/api/reveal-path', express.json(), (req, res) => {
    const { path: raw, open } = req.body as { path?: unknown; open?: unknown };
    if (typeof raw !== 'string' || !isAbsolute(raw)) { res.status(400).json({ error: 'absolute path required' }); return; }
    const filePath = resolve(raw);
    if (!fs.existsSync(filePath)) { res.status(404).json({ error: 'not found' }); return; }
    const isDir = fs.statSync(filePath).isDirectory();
    const openIt = open === true && (isDir || /\.html?$/i.test(filePath));
    let file: string;
    let args: string[];
    if (process.platform === 'darwin') { file = 'open'; args = openIt ? [filePath] : ['-R', filePath]; }
    else if (process.platform === 'win32') { file = 'explorer.exe'; args = [openIt ? filePath : `/select,${filePath}`]; }
    else { file = 'xdg-open'; args = [openIt ? filePath : dirname(filePath)]; }
    execFile(file, args, (err) => {
      // explorer.exe exits 1 even on success.
      if (err && process.platform !== 'win32') res.status(500).json({ error: err.message });
      else res.json({ ok: true });
    });
  });

  // Paste image endpoint: receives base64-encoded image, writes to tmp file, returns path + preview URL
  app.post('/api/paste-image', express.json({ limit: '10mb' }), (req, res) => {
    const { base64, ext } = req.body as { base64: string; ext: string };
    // `ext` lands in a filename — without this a `../` walks out of the temp dir.
    if (typeof ext !== 'string' || !/^[a-z0-9]{1,5}$/i.test(ext)) {
      res.status(400).json({ error: 'invalid ext' });
      return;
    }
    if (typeof base64 !== 'string') { res.status(400).json({ error: 'base64 required' }); return; }
    const tmpDir = os.tmpdir();
    const filename = `overlord-paste-${Date.now()}.${ext}`;
    const filepath = join(tmpDir, filename);
    fs.writeFileSync(filepath, Buffer.from(base64, 'base64'));
    res.json({
      path: filepath,
      previewUrl: `data:image/${ext};base64,${base64}`,
    });
  });

  // Serve pasted images by path (only overlord-paste-* files from temp dir)
  app.get('/api/paste-image', (req, res) => {
    const raw = typeof req.query.path === 'string' ? req.query.path : '';
    if (!raw || !basename(raw).startsWith('overlord-paste-')) {
      res.status(403).send('Forbidden');
      return;
    }
    // The basename check alone allowed any directory holding an `overlord-paste-*`
    // name; the guard pins it to the temp dir (and the other allowed roots).
    const guarded = resolveAllowedPath(raw);
    if (!guarded.ok) { res.status(guarded.status).send('Forbidden'); return; }
    const filePath = guarded.path;
    try {
      if (!fs.existsSync(filePath)) { res.status(404).send('Not found'); return; }
      const ext = filePath.split('.').pop()?.toLowerCase();
      const mime = ext === 'png' ? 'image/png' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : 'application/octet-stream';
      res.setHeader('Content-Type', mime);
      res.send(fs.readFileSync(filePath));
    } catch { res.status(500).send('Error'); }
  });

  // Directory browser for new-folder spawn dialog
  app.get('/api/directories', (req, res) => {
    const requestedPath = typeof req.query.path === 'string' ? req.query.path : '';
    // 'browse' widens to $HOME: the spawn dialog has to reach project folders
    // that are not rooms yet. It still keeps /etc, /var and secret dirs out.
    const guarded = resolveAllowedPath(requestedPath || process.cwd(), { mode: 'browse' });
    if (!guarded.ok) { res.status(guarded.status).json({ error: guarded.reason }); return; }
    try {
      const resolved = guarded.path;
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        res.status(400).json({ error: 'Not a valid directory' });
        return;
      }
      // Null the parent link once it leaves the browsable area, so "up" stops
      // at the boundary instead of offering a 403.
      const parentDir = dirname(resolved);
      const parent = parentDir !== resolved && resolveAllowedPath(parentDir, { mode: 'browse' }).ok
        ? parentDir
        : null;
      const entries = fs.readdirSync(resolved, { withFileTypes: true });
      const dirs = entries
        .filter(e => e.isDirectory() && !e.name.startsWith('$') && e.name !== 'System Volume Information')
        .map(e => e.name)
        .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
      res.json({ current: resolved, parent, dirs });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') {
        res.status(403).json({ error: 'Permission denied' });
      } else {
        res.status(500).json({ error: (err as Error).message });
      }
    }
  });

  // Return skills and agents from .claude/skills and .claude/agents in a workspace cwd
  app.get('/api/skills-agents', (req, res) => {
    const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
    if (!cwd) { res.status(400).json({ error: 'cwd query param required' }); return; }
    // Sibling cwd routes all gate on this; this one did not, and it returns
    // full file contents.
    if (!stateManager.isKnownRoomCwd(cwd)) { res.status(403).json({ error: 'unknown cwd' }); return; }

    function extractDescription(raw: string): string {
      // Try YAML frontmatter description field first
      const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (fmMatch) {
        const descMatch = fmMatch[1].match(/^description:\s*(.+)$/m);
        if (descMatch) return descMatch[1].trim();
      }
      // Fall back to first non-empty non-frontmatter/non-heading paragraph line
      const body = raw.replace(/^---[\s\S]*?---\r?\n?/, '');
      const lines = body.split('\n');
      // Skip h1 headings, return first content line
      const h1 = lines.find(l => /^#\s/.test(l));
      if (h1) {
        const after = lines.slice(lines.indexOf(h1) + 1);
        const first = after.find(l => l.trim().length > 0 && !/^#/.test(l));
        if (first) return first.replace(/^\*\*/, '').replace(/\*\*$/, '').trim().slice(0, 120);
      }
      const first = lines.find(l => l.trim().length > 0 && !/^#/.test(l));
      return (first ?? '').trim().slice(0, 120);
    }

    function parseMdFile(filePath: string, name: string): { name: string; description: string; content: string } {
      try {
        const raw = fs.readFileSync(filePath, 'utf-8');
        return { name, description: extractDescription(raw), content: raw };
      } catch { return { name, description: '', content: '' }; }
    }

    function readDir(dir: string): { name: string; description: string }[] {
      if (!fs.existsSync(dir)) return [];
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        const results: { name: string; description: string }[] = [];
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
          if (entry.isDirectory()) {
            // Skill/agent as a directory — look for SKILL.md, AGENT.md, or README.md
            const candidates = ['SKILL.md', 'AGENT.md', 'README.md'];
            for (const candidate of candidates) {
              const mdPath = join(dir, entry.name, candidate);
              if (fs.existsSync(mdPath)) {
                results.push(parseMdFile(mdPath, entry.name));
                break;
              }
            }
          } else if (entry.isFile() && entry.name.endsWith('.md')) {
            results.push(parseMdFile(join(dir, entry.name), basename(entry.name, '.md')));
          }
        }
        return results;
      } catch { return []; }
    }

    const skills = readDir(join(cwd, '.claude', 'skills'));
    const agents = readDir(join(cwd, '.claude', 'agents'));
    res.json({ skills, agents });
  });

  // Color: PUT /api/sessions/:sessionId/color — set avatar color for a session (persisted by ovrId)
  app.put('/api/sessions/:sessionId/color', express.json(), (req, res) => {
    const { sessionId } = req.params;
    const color = typeof req.body?.color === 'string' ? req.body.color.trim() : '';
    if (!color) { res.status(400).json({ error: 'color required' }); return; }
    const ok = stateManager.setSessionColor(sessionId, color);
    if (!ok) { res.status(404).json({ error: 'session not found' }); return; }
    res.json({ ok: true });
  });

  // Desk span: PUT /api/sessions/:sessionId/desk-span — card size in room grid
  // cells. `{ auto: true }` clears it so the card sizes itself to its content.
  app.put('/api/sessions/:sessionId/desk-span', express.json(), (req, res) => {
    const { sessionId } = req.params;
    const body = req.body;
    const span = body?.auto === true ? null : body;
    if (span !== null && !isDeskSpan(span)) {
      res.status(400).json({ error: 'body must be { w: 1–3, h: 1–4 } integers or { auto: true }' });
      return;
    }
    const ok = stateManager.setDeskSpan(sessionId, span);
    if (!ok) { res.status(404).json({ error: 'session not found' }); return; }
    res.json({ ok: true });
  });

  // Group: PUT /api/sessions/:sessionId/group — file the session under a group
  // in the side room list. `{ group: null }` or an empty name ungroups it.
  app.put('/api/sessions/:sessionId/group', express.json(), (req, res) => {
    const raw = req.body?.group;
    if (raw !== null && typeof raw !== 'string') { res.status(400).json({ error: 'group must be a string or null' }); return; }
    const group = typeof raw === 'string' ? raw.trim() : '';
    if (group.length > 40) { res.status(400).json({ error: 'group name max 40 chars' }); return; }
    const ok = stateManager.setSessionGroup(req.params.sessionId, group || null);
    if (!ok) { res.status(404).json({ error: 'session not found' }); return; }
    res.json({ ok: true });
  });

  // Phone: the closed sessions of one room, for its "Inactive" group. They are
  // kept out of the lite snapshot stream; see liteSnapshot.ts.
  app.get('/api/lite/inactive', (req, res) => {
    const roomId = req.query.room;
    if (typeof roomId !== 'string' || !roomId) { res.status(400).json({ error: 'room query param required' }); return; }
    const room = stateManager.getSnapshot().rooms.find(r => r.id === roomId);
    if (!room) { res.status(404).json({ error: 'room not found' }); return; }
    res.json({ sessions: liteInactive(room) });
  });

  // The phone's Details sheet: GET /api/lite/details?id=<overlordId | sessionId>
  app.get('/api/lite/details', (req, res) => {
    const id = req.query.id;
    if (typeof id !== 'string' || !id) { res.status(400).json({ error: 'id query param required' }); return; }
    for (const room of stateManager.getSnapshot().rooms) {
      const session = room.sessions.find(s => s.overlordId === id || s.sessionId === id);
      if (session) { res.json(liteSessionDetails(room, session)); return; }
    }
    res.status(404).json({ error: 'session not found' });
  });

  // Star: PUT /api/sessions/:sessionId/star — { starred: boolean }
  app.put('/api/sessions/:sessionId/star', express.json(), (req, res) => {
    const starred = req.body?.starred;
    if (typeof starred !== 'boolean') { res.status(400).json({ error: 'starred must be a boolean' }); return; }
    const ok = stateManager.setSessionStarred(req.params.sessionId, starred);
    if (!ok) { res.status(404).json({ error: 'session not found' }); return; }
    res.json({ ok: true });
  });

  // Icon: PUT /api/sessions/:sessionId/icon — set avatar glyph for a session (persisted by ovrId)
  app.put('/api/sessions/:sessionId/icon', express.json(), (req, res) => {
    const { sessionId } = req.params;
    const icon = req.body?.icon;
    if (!isWorkerIcon(icon)) {
      res.status(400).json({ error: `icon must be one of: ${WORKER_ICONS.join(', ')}` });
      return;
    }
    const ok = stateManager.setSessionIcon(sessionId, icon);
    if (!ok) { res.status(404).json({ error: 'session not found' }); return; }
    res.json({ ok: true });
  });

  // Voice override: PUT /api/sessions/:sessionId/voice-override — per-session
  // voice config merged over the global settings. `{}` clears it.
  app.put('/api/sessions/:sessionId/voice-override', express.json(), (req, res) => {
    const { sessionId } = req.params;
    const raw = req.body?.override;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      res.status(400).json({ error: 'override object required' });
      return;
    }
    const clean = sanitizeVoiceOverride(raw as Record<string, unknown>);
    const ok = stateManager.setSessionVoiceOverride(sessionId, clean);
    if (!ok) { res.status(404).json({ error: 'session not found' }); return; }
    res.json({ ok: true, override: clean });
  });

  app.put('/api/sessions/:sessionId/name', express.json(), (req, res) => {
    const { sessionId } = req.params;
    const name = typeof req.body?.name === 'string' ? req.body.name : '';
    const ok = stateManager.setSessionName(sessionId, name);
    if (!ok) { res.status(404).json({ error: 'session not found' }); return; }
    res.json({ ok: true });
  });

  // Notes: GET /api/notes — all notes (for bulk display in worker cards).
  // Keyed by the overlord's current sessionId so the client can look up by its
  // live session handle without knowing the overlordId.
  app.get('/api/notes', (_req, res) => {
    const out: Record<string, string> = {};
    for (const rec of sessionStore.listActive()) {
      if (typeof rec.notes === 'string' && rec.notes.length > 0) {
        out[rec.lineage.currentSessionId] = rec.notes;
      }
    }
    res.json(out);
  });

  // Notes: GET /api/sessions/:sessionId/notes
  app.get('/api/sessions/:sessionId/notes', (req, res) => {
    const { sessionId } = req.params;
    res.json({ notes: sessionStore.getBySessionId(sessionId)?.notes ?? '' });
  });

  // Notes: PUT /api/sessions/:sessionId/notes
  app.put('/api/sessions/:sessionId/notes', express.json(), (req, res) => {
    const { sessionId } = req.params;
    const content = typeof req.body?.notes === 'string' ? req.body.notes : '';
    let rec = sessionStore.getBySessionId(sessionId);
    if (!rec) {
      const live = stateManager.getSession(sessionId);
      if (live) rec = sessionStore.ensureFromLive(live);
    }
    if (rec) sessionStore.patch(rec.overlordId, { notes: content === '' ? undefined : content });
    res.json({ ok: true });
  });

  // Archive: list entries for a room
  app.get('/api/archive/by-room/:roomId', (req, res) => {
    const { roomId } = req.params;
    res.json({ entries: archivePrState.apply(archiveManager.listByRoom(roomId)) });
  });

  // Cleanup (Settings → General → Cleanup): closed sessions, in every room,
  // whose transcript has not been touched for `days` days. Read-only — the
  // client archives the ones the user confirms via POST /api/archive/:sessionId.
  app.get('/api/cleanup/stale-sessions', (req, res) => {
    const days = Number(req.query.days);
    if (!Number.isFinite(days) || days < 1) { res.status(400).json({ error: 'days query param required (>= 1)' }); return; }
    const visible = stateManager.getSnapshot().rooms.flatMap(room => room.sessions.map(session => ({ ...session, roomCwd: room.cwd, roomName: room.name })));
    const stale = selectStaleSessions(visible, days, (session) => {
      const transcript = resolveTranscriptPath(session);
      if (!transcript) return null;
      try { return fs.statSync(transcript).mtimeMs; } catch { return null; }
    });
    res.json({
      sessions: stale.map(({ session, lastTouchedAt }) => ({
        sessionId: session.sessionId,
        name: session.proposedName ?? session.slug ?? session.sessionId.slice(0, 8),
        cwd: session.roomCwd,
        roomName: session.roomName,
        lastTouchedAt: new Date(lastTouchedAt).toISOString(),
      })),
    });
  });

  // Archive: full list
  app.get('/api/archive', (_req, res) => {
    res.json({ entries: archivePrState.apply(archiveManager.list()) });
  });

  // Archive: on-demand stats for an archived session (start/finish/duration/counts)
  app.get('/api/archive/:sessionId/stats', (req, res) => {
    const { sessionId } = req.params;
    const entry = archiveManager.get(sessionId);
    if (!entry) { res.status(404).json({ error: 'archive entry not found' }); return; }
    try {
      const stats = computeArchiveStats(entry);
      res.json(stats);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Archive: read transcript activity feed for an archived session
  app.get('/api/archive/:sessionId/transcript', (req, res) => {
    const { sessionId } = req.params;
    const entry = archiveManager.get(sessionId);
    if (!entry) { res.status(404).json({ error: 'archive entry not found' }); return; }
    try {
      if (!fs.existsSync(entry.transcriptPath)) {
        res.status(404).json({ error: 'archived transcript missing' });
        return;
      }
      const state = readTranscriptState(entry.transcriptPath);
      // Viewing counts as "opened": bulk delete of old archives spares it.
      archiveManager.markOpened(sessionId);
      res.json({
        sessionId,
        name: entry.name,
        archivedAt: entry.archivedAt,
        cwd: entry.cwd,
        activityFeed: state.activityFeed ?? [],
        lastMessage: state.lastMessage,
        lastActivity: state.lastActivity,
        model: state.model,
        intent: entry.intent,
        notes: entry.notes,
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Archive: free-text search across all archived transcripts.
  // Mirrors the client-side search logic in packages/client/src/lib/search.tsx.
  /** Search the activity feeds of LIVE sessions.
   *
   *  Until focus-scoped snapshots, AdvancedSearchPopup searched
   *  `session.activityFeed` client-side. The feed is now sent only for the
   *  focused session, so cross-session search has to run here. This is also
   *  strictly better: it scans the FULL in-memory feed, where the client only
   *  ever saw the ~10-item snapshot tail and silently missed older matches.
   *
   *  Returns raw matching items; the client builds excerpts with its existing
   *  searchFeed(), so highlight behaviour stays identical. */
  app.get('/api/search', (req, res) => {
    const q = String(req.query.q ?? '').trim();
    const perSession = Math.min(200, Math.max(1, parseInt(String(req.query.perSession ?? '50'), 10) || 50));
    if (q.length < 2) { res.json({ sessions: [], truncated: false }); return; }
    const qLower = q.toLowerCase();

    const corpus = (item: { kind?: string; isRedacted?: boolean; content?: string; inputJson?: string; resultJson?: string }): string => {
      if (item.kind === 'thinking' && item.isRedacted) return '';
      const parts = [item.content ?? ''];
      if (item.inputJson) parts.push(item.inputJson);
      if (item.resultJson) parts.push(item.resultJson);
      return parts.join(' ');
    };

    const out: Array<{ sessionId: string; overlordId?: string; subagentId?: string; items: unknown[] }> = [];
    let truncated = false;
    for (const sid of stateManager.getAllSessionIds()) {
      const session = stateManager.getSession(sid);
      if (!session) continue;
      const hits = (session.activityFeed ?? []).filter(i => corpus(i).toLowerCase().includes(qLower));
      if (hits.length > 0) {
        if (hits.length > perSession) truncated = true;
        out.push({ sessionId: session.sessionId, overlordId: session.overlordId, items: hits.slice(-perSession) });
      }
      for (const sub of session.subagents ?? []) {
        const subHits = (sub.activityFeed ?? []).filter(i => corpus(i).toLowerCase().includes(qLower));
        if (subHits.length > 0) {
          if (subHits.length > perSession) truncated = true;
          out.push({ sessionId: session.sessionId, overlordId: session.overlordId, subagentId: sub.agentId, items: subHits.slice(-perSession) });
        }
      }
    }
    res.json({ sessions: out, truncated });
  });

  /** Which office sessions (live and closed, not archived) mention `q` in
   *  their conversation, and where: your text, the agent's, or a tool call.
   *  Backs the source labels of the top search box. Answered by an in-memory
   *  index in a worker thread — the first call after a restart builds it. */
  const transcriptPathCache = new Map<string, { path: string | null; at: number }>();
  const TRANSCRIPT_PATH_TTL_MS = 60_000;
  app.get('/api/search/sources', async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    if (q.length < 2) { res.json({ sources: {} }); return; }
    const now = Date.now();
    const byPath = new Map<string, string[]>();
    for (const sid of stateManager.getAllSessionIds()) {
      const session = stateManager.getSession(sid);
      if (!session || archiveManager.isArchived(sid)) continue;
      // Resolution can walk project dirs; a minute-old answer is fine per keystroke.
      let cached = transcriptPathCache.get(sid);
      if (!cached || now - cached.at > TRANSCRIPT_PATH_TTL_MS) {
        cached = { path: resolveTranscriptPath(session), at: now };
        transcriptPathCache.set(sid, cached);
      }
      if (!cached.path) continue;
      const list = byPath.get(cached.path) ?? [];
      list.push(sid);
      byPath.set(cached.path, list);
    }
    try {
      const result = await searchTranscripts(q, [...byPath.keys()]);
      if (result === null) { res.json({ sources: {}, superseded: true }); return; }
      const sources: Record<string, ConversationSource[]> = {};
      const snippets: Record<string, Partial<Record<ConversationSource, string>>> = {};
      for (const [p, hit] of Object.entries(result)) {
        for (const sid of byPath.get(p) ?? []) { sources[sid] = hit.sources; snippets[sid] = hit.snippets; }
      }
      res.json({ sources, snippets });
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.get('/api/archive/search', (req, res) => {
    const q = String(req.query.q ?? '').trim();
    const limit = Math.min(1000, Math.max(1, parseInt(String(req.query.limit ?? '300'), 10) || 300));
    if (q.length < 2) { res.json({ entries: [], truncated: false }); return; }
    const qLower = q.toLowerCase();

    function buildCorpus(item: { kind?: string; isRedacted?: boolean; content?: string; inputJson?: string }): string {
      if (item.kind === 'thinking' && item.isRedacted) return '';
      const parts: string[] = [item.content ?? ''];
      if (item.inputJson) parts.push(item.inputJson);
      return parts.join(' ');
    }

    function makeExcerpt(corpus: string, windowSize = 120): { text: string; start: number; end: number } {
      const lower = corpus.toLowerCase();
      const idx = lower.indexOf(qLower);
      if (idx === -1) return { text: corpus.slice(0, windowSize), start: -1, end: -1 };
      const half = Math.floor(windowSize / 2);
      const from = Math.max(0, idx - half + Math.floor(q.length / 2));
      const to = Math.min(corpus.length, from + windowSize);
      const adjusted = Math.max(0, to - windowSize);
      const text = (adjusted > 0 ? '…' : '') + corpus.slice(adjusted, to) + (to < corpus.length ? '…' : '');
      const matchInExcerpt = idx - adjusted + (adjusted > 0 ? 1 : 0);
      return { text, start: matchInExcerpt, end: matchInExcerpt + q.length };
    }

    const TRUNC = 400;
    const entries: Array<{ entry: unknown; matches: unknown[] }> = [];
    let total = 0;
    let truncated = false;

    for (const entry of archiveManager.list()) {
      if (total >= limit) { truncated = true; break; }
      const matches: unknown[] = [];

      // Synthetic JIRA items from the persisted record's jiraKeys (with title
      // when the server-side cache has it). Matches each "KEY — Title" line.
      const jiraKeys = sessionStore.getByOverlordId(entry.overlordId)?.jiraKeys ?? [];
      for (const key of jiraKeys) {
        if (total + matches.length >= limit) { truncated = true; break; }
        const title = getCachedJiraTitle(key);
        const content = title ? `${key} — ${title}` : key;
        if (!content.toLowerCase().includes(qLower)) continue;
        const { text, start, end } = makeExcerpt(content);
        matches.push({
          item: { kind: 'tool', toolName: 'JIRA', content: content.slice(0, TRUNC) },
          excerpt: text,
          boldRanges: start >= 0 ? [[start, end]] : [],
        });
      }

      if (fs.existsSync(entry.transcriptPath)) {
        let feed: NonNullable<ReturnType<typeof readTranscriptState>['activityFeed']> = [];
        try {
          feed = readTranscriptState(entry.transcriptPath).activityFeed ?? [];
        } catch { feed = []; }
        for (const item of feed) {
          if (total + matches.length >= limit) { truncated = true; break; }
          const corpus = buildCorpus(item);
          if (!corpus.toLowerCase().includes(qLower)) continue;
          const { text, start, end } = makeExcerpt(corpus);
          matches.push({
            item: {
              kind: item.kind,
              role: item.role,
              toolName: item.toolName,
              timestamp: item.timestamp,
              content: (item.content ?? '').slice(0, TRUNC),
              inputJson: item.inputJson ? item.inputJson.slice(0, TRUNC) : undefined,
              isRedacted: item.isRedacted,
            },
            excerpt: text,
            boldRanges: start >= 0 ? [[start, end]] : [],
          });
        }
      }
      // A session whose name matches is a hit by itself (the client marks it).
      if (matches.length > 0 || (entry.name ?? '').toLowerCase().includes(qLower)) {
        entries.push({ entry, matches });
        total += matches.length;
      }
    }

    res.json({ entries, truncated });
  });

  // Archive: archive a live session
  // Archive a session: shared by the UI route below and `ovr session archive`
  // (sessionAdminRoutes). Resolves with the HTTP reply as soon as the session is
  // out of the room; the heavy work goes on after that.
  const archiveSession = (sessionId: string): Promise<{ status: number; body: Record<string, unknown> }> => new Promise((reply) => {
    void (async () => {
      const session = stateManager.getSession(sessionId);
      if (!session) { reply({ status: 404, body: { error: 'session not found' } }); return; }
      if (archiveManager.isArchived(sessionId)) {
        reply({ status: 200, body: { ok: true, entry: archiveManager.get(sessionId), alreadyArchived: true } });
        return;
      }
      // Resolve transcript: the same resolver the live reader uses (Codex /
      // OpenCode rollouts live outside ~/.claude/projects, under their own id),
      // then walk the --resume parent chain. Sessions spawned via `--resume`
      // often share the parent's transcript and never write one under their own
      // sessionId, so the direct lookup misses them.
      let sourceTranscript: string | null = resolveTranscriptPath(session);
      if (!sourceTranscript) {
        const visited = new Set<string>([sessionId]);
        let cursor: string | undefined = session.resumedFrom;
        while (cursor && !visited.has(cursor)) {
          visited.add(cursor);
          const candidate = findTranscriptPath(session.cwd, cursor) ?? findTranscriptPathAnywhere(cursor);
          if (candidate) { sourceTranscript = candidate; break; }
          cursor = stateManager.getSession(cursor)?.resumedFrom;
        }
      }

      // Capture fields that depend on live state BEFORE we remove the session.
      // `session` is a live object; remove() only drops it from the Map, so its
      // fields stay readable through the captured reference.
      const capturedCwd = session.cwd;
      const capturedName = session.proposedName ?? sessionId.slice(0, 8);
      const capturedPid = session.pid;
      const capturedProvider = session.provider;
      const capturedSessionType = session.sessionType;
      const capturedStartedAt = session.startedAt;
      const capturedColor = stateManager.sessionColor(sessionId);
      const capturedLastMessage = session.lastMessage;
      const capturedLastActivity = session.lastActivity;
      const capturedModel = session.model;
      // Archive terminates the session for every type, not just bridge — an
      // archived card whose Claude (and MCP servers) kept running was the
      // source of leaked processes and of auto-resume re-spawning it.
      // A closed session's process is already gone, and its recorded pid may
      // since belong to an unrelated process — never signal it. (A live PTY is
      // still killed by deleteSession through its ptyId.)
      const pidToKill = session.state === 'closed' ? undefined : capturedPid;

      // FAST PATH: yank session from state IMMEDIATELY, before any git/transcript I/O.
      // The setImmediate yield flushes the snapshot broadcast so the worker disappears
      // from the room within a frame, instead of waiting on `git` + transcript reads.
      stateManager.remove(sessionId);
      await new Promise<void>(resolve => setImmediate(resolve));

      // Respond NOW. Heavy work (git subprocess, transcript read, transcript copy,
      // process kill, file cleanup) runs in the background — the room is already
      // empty in the broadcast snapshot, and `archive:added` populates the archive
      // list when the work finishes.
      reply({ status: 200, body: { ok: true, pending: true, sessionId } });

      // Run git status + transcript read in parallel — they're independent.
      const [gitResult, transcriptResult] = await Promise.all([
        (async () => {
          if (capturedSessionType === 'note') return { branch: undefined, pr: undefined };
          try {
            const git = await readGitStatus(capturedCwd, stateManager.getPrCache());
            const cachedPr = stateManager.getPrCache().get(capturedCwd, git?.branch ?? undefined);
            return { branch: git?.branch, pr: cachedPr };
          } catch { return { branch: undefined, pr: undefined }; }
        })(),
        (async () => {
          if (!sourceTranscript || !fs.existsSync(sourceTranscript)) return undefined;
          try { return readTranscriptState(sourceTranscript); } catch { return undefined; }
        })(),
      ]);

      const archiveParams = {
        sessionId,
        cwd: capturedCwd,
        name: capturedName,
        pid: capturedPid,
        sourceTranscriptPath: sourceTranscript,
        provider: capturedProvider,
        sessionType: capturedSessionType,
        startedAt: capturedStartedAt,
        color: capturedColor,
        gitBranch: gitResult.branch ?? undefined,
        pullRequest: gitResult.pr ?? undefined,
        lastMessage: transcriptResult?.lastMessage ?? capturedLastMessage,
        lastActivity: transcriptResult?.lastActivity ?? capturedLastActivity,
        model: transcriptResult?.model ?? capturedModel,
      };

      // Heavy work: transcript copy + process kill + file cleanup
      const entry = archiveManager.archive(archiveParams);
      if (entry && capturedSessionType === 'note') {
        // Nothing to kill or unlink — deleteSession would wipe the note's content.
        if (broadcastRaw) broadcastRaw({ type: 'archive:added', entry });
        log('session:killed', 'Notepad archived', { sessionId, sessionName: entry.name });
        return;
      }
      if (!entry) {
        // Nothing was copied, so deleting would lose the session. Put it back
        // (still running) and tell the client.
        stateManager.rehydrateFromSessionStore(sessionId);
        if (broadcastRaw) broadcastRaw({ type: 'archive:failed', sessionId, reason: 'transcript not found' });
        log('info', 'Session archive failed (transcript missing) — session kept', { sessionId, sessionName: capturedName });
        return;
      }
      deleteSession(sessionId, pidToKill, 'archive');
      if (broadcastRaw) {
        broadcastRaw({ type: 'archive:added', entry });
      }
      log('session:killed', 'Session archived', { sessionId, sessionName: entry.name });
    })();
  });
  app.post('/api/archive/:sessionId', (req, res) => {
    stateManager.setPendingStop(req.params.sessionId, null);
    void archiveSession(req.params.sessionId).then(r => res.status(r.status).json(r.body));
  });

  // Close / archive when it finishes: PUT /api/sessions/:sessionId/pending-stop
  // { action: 'close' | 'archive' | null }. A light check every 2 s, only over
  // records that carry a request, runs it once the session stops working.
  app.put('/api/sessions/:sessionId/pending-stop', express.json(), (req, res) => {
    const action = req.body?.action;
    if (action !== null && !isPendingStopAction(action)) { res.status(400).json({ error: 'action must be close, archive or null' }); return; }
    if (!stateManager.setPendingStop(req.params.sessionId, action)) { res.status(404).json({ error: 'session not found' }); return; }
    res.json({ ok: true });
  });
  const pendingIdle = new Map<string, number>();
  const checkPendingStops = () => {
    for (const rec of sessionStore.listActive()) {
      const pending = rec.pendingStop;
      if (!pending) { pendingIdle.delete(rec.overlordId); continue; }
      const live = stateManager.getActiveClaudeByOvr(rec.overlordId);
      const step = stepPendingStop(live?.state, pendingIdle.get(rec.overlordId) ?? 0);
      if (step.kind === 'wait') { pendingIdle.set(rec.overlordId, step.idle); continue; }
      pendingIdle.delete(rec.overlordId);
      // Clear first: the stop runs once, whatever happens next.
      stateManager.setPendingStop(rec.overlordId, null);
      if (step.kind === 'drop' || !live) continue;
      log('info', `Session ${pending.action} when finished`, { sessionId: live.sessionId, sessionName: live.proposedName });
      if (pending.action === 'close') {
        closeSessionNow({ stateManager, ptyManager, ovrToPty, ptyToOvr }, live.sessionId);
      } else {
        void archiveSession(live.sessionId);
      }
    }
  };
  setInterval(checkPendingStops, PENDING_STOP_CHECK_MS).unref();

  // Archive: unarchive — restore transcript into ~/.claude/projects and drop the entry
  const unarchiveSession = (sessionId: string): { status: number; body: Record<string, unknown> } => {
    const entry = archiveManager.get(sessionId);
    if (!entry) return { status: 404, body: { error: 'archive entry not found' } };
    if (!archiveManager.unarchiveForAdoption(sessionId)) return { status: 500, body: { error: 'failed to restore transcript' } };
    stateManager.rehydrateFromSessionStore(sessionId);
    if (broadcastRaw) broadcastRaw({ type: 'archive:removed', sessionId, roomId: entry.roomId });
    log('info', 'Session unarchived', { sessionId, sessionName: entry.name });
    return { status: 200, body: { ok: true, sessionId, cwd: entry.cwd, name: entry.name } };
  };
  app.post('/api/archive/:sessionId/unarchive', (req, res) => {
    const r = unarchiveSession(req.params.sessionId);
    res.status(r.status).json(r.body);
  });

  // Archive: delete — permanently remove an archived session (transcripts +
  // record). Does NOT restore the transcript. No going back.
  const deleteArchivedSession = (sessionId: string, via?: string): { status: number; body: Record<string, unknown> } => {
    const entry = archiveManager.get(sessionId);
    if (!entry) return { status: 404, body: { error: 'archive entry not found' } };
    if (!archiveManager.deleteArchive(sessionId)) return { status: 500, body: { error: 'failed to delete archive' } };
    if (broadcastRaw) broadcastRaw({ type: 'archive:removed', sessionId, roomId: entry.roomId });
    log('session:killed', 'Archived session deleted', { sessionId, sessionName: entry.name, ...(via ? { extra: via } : {}) });
    return { status: 200, body: { ok: true, sessionId, roomId: entry.roomId } };
  };
  app.delete('/api/archive/:sessionId', (req, res) => {
    const r = deleteArchivedSession(req.params.sessionId);
    res.status(r.status).json(r.body);
  });

  // Resume a closed session without a client (`ovr session open`).
  const openSession = async (sessionId: string, prompt?: string): Promise<{ status: number; body: Record<string, unknown> }> => {
    const session = stateManager.getSession(sessionId);
    if (!session) return { status: 404, body: { error: 'session not found' } };
    if (session.sessionType === 'note' || session.sessionType === 'raw') {
      return { status: 400, body: { error: 'a note or a plain shell has no agent session to open' } };
    }
    if (hasLivePty(sessionId, { ovrToPty, ptyManager })) return { status: 200, body: { ok: true, alreadyOpen: true } };
    const provider = session.provider;
    if (isManagedProvider(provider) && !resolveProviderBinary(provider)) {
      return { status: 409, body: { error: `${provider} CLI is not installed` } };
    }
    if (!isManagedProvider(provider)) {
      const holder = await findExistingClaudeResumePid(sessionId);
      if (holder) return { status: 409, body: { error: `a claude process (pid ${holder.pid}) already has this session open` } };
    }
    const ptyId = await openClosedSession(
      { sessionId, cwd: session.cwd, provider, providerSessionId: session.providerSessionId, prompt },
      { stateManager, ptyManager, ovrToPty, ptyToOvr, linkageTracker, broadcastRaw },
    );
    if (!ptyId) return { status: 409, body: { error: 'could not open the session: its transcript is missing or the CLI failed to start (see the server log)' } };
    log('session:resumed', 'Session opened via ovr', { sessionId, sessionName: session.proposedName ?? sessionId.slice(0, 8) });
    return { status: 200, body: { ok: true, sessionId } };
  };

  // `ovr session ls|open|archive|unarchive|delete` — see sessionAdminRoutes.ts.
  registerSessionAdminRoutes(app, {
    listLive: () => stateManager.getSnapshot().rooms.flatMap(r => r.sessions
      .filter(s => !s.isWorker)
      .map(s => ({ kind: 'live' as const, sessionId: s.sessionId, overlordId: s.overlordId ?? s.sessionId, name: s.proposedName ?? '', state: s.state, room: r.name }))),
    listArchived: () => archiveManager.list().map(e => ({ kind: 'archived' as const, sessionId: e.sessionId, overlordId: e.overlordId, name: e.name, state: 'archived', room: e.cwd })),
    callerOvrId: (src) => {
      const t = resolvePinTarget({ ptyId: src.ptyId, overlordId: src.overlordId, sessionId: src.sessionId });
      return 'error' in t || t.kind !== 'session' ? undefined : t.ovrId;
    },
    archive: archiveSession,
    unarchive: unarchiveSession,
    open: openSession,
    deleteLive: (sessionId, reason) => deleteSession(sessionId, stateManager.getSession(sessionId)?.pid, reason),
    deleteArchived: deleteArchivedSession,
  });

  // "Clear older than 7 / 30 days" — see conversationTrimRoutes.ts.
  registerConversationTrimRoutes(app, {
    getSession: (id) => stateManager.getSession(id) ?? stateManager.getActiveClaudeByOvr(id),
    transcriptPath: (s) => s.transcriptPath ?? findTranscriptPath(s.cwd, s.sessionId),
    hasPty: (ovrId) => ovrToPty.has(ovrId),
    // Same steps as the WS `session:close`: kill the PTY subtree, drop the
    // links, mark closed. The record and the transcript stay.
    closeSession: (s) => {
      const ovrId = s.overlordId ?? s.sessionId;
      const ptyId = ovrToPty.get(ovrId);
      if (ptyId) {
        ptyManager.kill(ptyId);
        ptyToOvr.delete(ptyId);
        ovrToPty.delete(ovrId);
      }
      stateManager.markClosed(s.sessionId);
    },
    isPidAlive: (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } },
    afterTrim: (s, transcriptPath) => {
      clearSessionCaches(s.sessionId, transcriptPath, s.cwd);
      markTranscriptDirty(transcriptPath);
    },
  });

  // Archive: clone-prepare — restore transcript into ~/.claude/projects but keep archive entry
  app.post('/api/archive/:sessionId/clone-prepare', (req, res) => {
    const { sessionId } = req.params;
    const entry = archiveManager.get(sessionId);
    if (!entry) { res.status(404).json({ error: 'archive entry not found' }); return; }
    const restored = archiveManager.restoreTranscript(sessionId);
    if (!restored) {
      res.status(500).json({ error: 'failed to restore transcript' });
      return;
    }
    archiveManager.markOpened(sessionId);
    res.json({ ok: true, sessionId, cwd: entry.cwd, name: entry.name });
  });

  // Return activity feed items before a given timestamp (for search "load context" feature)
  app.get('/api/sessions/:sessionId/activity-before', (req, res) => {
    const { sessionId } = req.params;
    const { timestamp, limit } = req.query;
    if (!timestamp || typeof timestamp !== 'string') {
      res.status(400).json({ error: 'timestamp query param required' });
      return;
    }
    // A codex/opencode transcript lives outside ~/.claude/projects; only the
    // session's own link finds it.
    const session = stateManager.getSession(sessionId);
    const transcriptPath = (session ? resolveTranscriptPath(session) : null) ?? findTranscriptPathAnywhere(sessionId);
    if (!transcriptPath) {
      res.json({ items: [] });
      return;
    }
    try {
      const result = readActivityBefore(transcriptPath, timestamp, Number(limit) || 100);
      // Muted `say` lines and side summaries are not in the transcript; add the ones in this page's window.
      const live = stateManager.getSession(sessionId);
      const muted = [...(live?.mutedSpeechItems ?? []), ...(live?.sideItems ?? [])];
      if (muted?.length) {
        const from = result.hasMore ? result.items.find(i => i.timestamp)?.timestamp : undefined;
        const inWindow = muted.filter(m => m.timestamp && m.timestamp < timestamp && (!from || m.timestamp >= from));
        if (inWindow.length) result.items = mergeByTime(result.items, inWindow);
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // ── Resolve session by PID ───────────────────────────────────────────────

  app.get('/api/resolve', (req, res) => {
    // `ptyId` (OVERLORD_PTY_ID from the spawn env) works for every provider and
    // does not depend on ~/.claude/sessions/{pid}.json, which newer claude omits.
    const ptyRaw = req.query.ptyId;
    if (typeof ptyRaw === 'string' && ptyRaw) {
      const rec = sessionStore.getByOverlordId(ptyToOvr.get(ptyRaw) ?? ptyRaw);
      if (!rec) { res.status(404).json({ error: `ptyId ${ptyRaw} not tracked by overlord` }); return; }
      res.json({ overlordId: rec.overlordId, sessionId: rec.lineage.currentSessionId, cwd: rec.cwd, roomCwd: sessionRoomCwd(rec) });
      return;
    }
    const pidRaw = req.query.pid;
    if (typeof pidRaw !== 'string' || !/^\d+$/.test(pidRaw)) {
      res.status(400).json({ error: 'pid query param required (numeric)' });
      return;
    }
    const pid = parseInt(pidRaw, 10);
    const home = process.env.HOME ?? process.env.USERPROFILE ?? os.homedir();
    const sessionFilePath = join(home, '.claude', 'sessions', `${pid}.json`);
    let sessionId: string | undefined;
    try {
      const raw = fs.readFileSync(sessionFilePath, 'utf-8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      sessionId = typeof parsed.sessionId === 'string' ? parsed.sessionId : undefined;
    } catch {
      res.status(404).json({ error: `no session file for pid ${pid}` });
      return;
    }
    if (!sessionId) {
      res.status(404).json({ error: `session file for pid ${pid} has no sessionId` });
      return;
    }
    const session = stateManager.getSession(sessionId);
    if (!session) {
      res.status(404).json({ error: `sessionId ${sessionId} not tracked by overlord` });
      return;
    }
    res.json({ overlordId: session.overlordId, sessionId, cwd: session.cwd });
  });

  // ── Artifacts ────────────────────────────────────────────────────────────

  const VALID_ARTIFACT_STATUSES: ArtifactStatus[] = ['draft', 'active', 'done', 'archived'];
  const VALID_ARTIFACT_KINDS: ArtifactKind[] = ['plan', 'summary', 'compact'];

  const emitArtifactChanged = (event: ArtifactChangedEvent): void => {
    if (broadcastRaw) {
      broadcastRaw(event);
      broadcastRaw({ type: 'snapshot', ...stateManager.getSnapshot() });
    }
  };

  const parseKind = (raw: unknown): ArtifactKind | undefined => {
    if (typeof raw !== 'string') return undefined;
    return VALID_ARTIFACT_KINDS.includes(raw as ArtifactKind) ? (raw as ArtifactKind) : undefined;
  };

  app.get('/api/artifacts', (req, res) => {
    const overlordId = typeof req.query.overlordId === 'string' ? req.query.overlordId : undefined;
    const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
    const kindRaw = typeof req.query.kind === 'string' ? req.query.kind : undefined;
    if (kindRaw && !VALID_ARTIFACT_KINDS.includes(kindRaw as ArtifactKind)) {
      res.status(400).json({ error: 'invalid kind' });
      return;
    }
    const kind = kindRaw as ArtifactKind | undefined;
    let artifacts: Artifact[];
    if (overlordId) artifacts = artifactStore.listByOverlord(overlordId, kind);
    else if (cwd) artifacts = artifactStore.listByCwd(cwd, kind);
    else artifacts = artifactStore.list(kind);
    res.json({ artifacts });
  });

  app.get('/api/artifacts/:artifactId', (req, res) => {
    const artifact = artifactStore.get(req.params.artifactId);
    if (!artifact) { res.status(404).json({ error: 'artifact not found' }); return; }
    res.json({ artifact });
  });

  app.post('/api/artifacts', express.json({ limit: '2mb' }), (req, res) => {
    const body = req.body as { overlordId?: unknown; title?: unknown; body?: unknown; kind?: unknown };
    const overlordId = typeof body.overlordId === 'string' ? body.overlordId : '';
    if (!overlordId) { res.status(400).json({ error: 'overlordId required' }); return; }
    const session = sessionStore.getByOverlordId(overlordId);
    if (!session) { res.status(404).json({ error: 'overlord not found' }); return; }
    const kind = parseKind(body.kind) ?? 'plan';
    const defaultTitle = kind === 'plan' ? 'Plan' : kind === 'summary' ? 'Summary' : 'Compact';
    const title = typeof body.title === 'string' && body.title.trim() ? body.title : defaultTitle;
    const artifactBody = typeof body.body === 'string' ? body.body : '';
    const artifact = artifactStore.create({
      kind,
      overlordId,
      cwd: session.cwd,
      title,
      body: artifactBody,
      source: 'user',
    });
    emitArtifactChanged({ type: 'artifact:changed', artifactId: artifact.artifactId, kind: artifact.kind, overlordId: artifact.overlordId, cwd: artifact.cwd, op: 'create' });
    res.json({ artifact });
  });

  app.put('/api/artifacts/:artifactId', express.json({ limit: '2mb' }), (req, res) => {
    const body = req.body as { title?: unknown; body?: unknown; status?: unknown };
    const patch: { title?: string; body?: string; status?: ArtifactStatus } = {};
    if (typeof body.title === 'string') patch.title = body.title;
    if (typeof body.body === 'string') patch.body = body.body;
    if (typeof body.status === 'string') {
      if (!VALID_ARTIFACT_STATUSES.includes(body.status as ArtifactStatus)) {
        res.status(400).json({ error: 'invalid status' }); return;
      }
      patch.status = body.status as ArtifactStatus;
    }
    const artifact = artifactStore.patch(req.params.artifactId, patch);
    if (!artifact) { res.status(404).json({ error: 'artifact not found' }); return; }
    emitArtifactChanged({ type: 'artifact:changed', artifactId: artifact.artifactId, kind: artifact.kind, overlordId: artifact.overlordId, cwd: artifact.cwd, op: 'update' });
    res.json({ artifact });
  });

  app.delete('/api/artifacts/:artifactId', (req, res) => {
    const existing = artifactStore.get(req.params.artifactId);
    if (!existing) { res.status(404).json({ error: 'artifact not found' }); return; }
    artifactStore.remove(req.params.artifactId);
    emitArtifactChanged({ type: 'artifact:changed', artifactId: existing.artifactId, kind: existing.kind, overlordId: existing.overlordId, cwd: existing.cwd, op: 'delete' });
    res.json({ ok: true });
  });
}
