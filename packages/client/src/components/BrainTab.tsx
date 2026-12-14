import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { renderMarkdown, stripFrontmatter } from '../lib/markdown';
import styles from './BrainTab.module.css';
import { RichMarkdownPane } from './FileEditorOverlay';

type MemoryType = 'user' | 'feedback' | 'project' | 'reference' | 'unknown';

interface BrainIdentityFile {
  path: string;
  firstLine: string;
  lineCount: number;
}

interface BrainMemoryEntry {
  name: string;
  description: string;
  type: MemoryType;
  file: string;
}

interface BrainHook {
  event: string;
  matcher: string | null;
  command: string;
  source: string;
}

interface BrainSkill {
  name: string;
  description: string;
  source: 'user' | 'project' | 'plugin';
  path: string;
}

interface BrainAgent {
  name: string;
  description: string;
  source: 'user' | 'project';
  path: string;
}

interface BrainMcpServer {
  name: string;
  command: string | null;
  args: string[];
  source: string;
  status: 'unknown';
}

interface BrainPermissionRule {
  rule: string;
  source: string;
}

interface BrainEffortTier {
  value: string | null;
  source: string | null;
}

interface BrainEffort {
  global: BrainEffortTier;
  project: BrainEffortTier;
  effective: string | null;
}

export interface BrainContext {
  cwd: string;
  identity: BrainIdentityFile[];
  memory: {
    indexPath: string | null;
    entries: BrainMemoryEntry[];
  };
  hooks: BrainHook[];
  skills: BrainSkill[];
  agents: BrainAgent[];
  mcpServers: BrainMcpServer[];
  permissions: {
    allow: BrainPermissionRule[];
    deny: BrainPermissionRule[];
  };
  effort: BrainEffort;
}

type CardKey = 'identity' | 'memory' | 'effort' | 'hooks' | 'skills' | 'agents' | 'mcp' | 'permissions';

const DEFAULT_OPEN: Record<CardKey, boolean> = {
  identity: true,
  memory: true,
  effort: true,
  hooks: true,
  skills: false,
  agents: false,
  mcp: false,
  permissions: false,
};

function useBrainContext(cwd: string | null) {
  const [data, setData] = useState<BrainContext | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchCtx = useCallback(async () => {
    if (!cwd) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/brain?cwd=${encodeURIComponent(cwd)}`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      const json = (await res.json()) as BrainContext;
      setData(json);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [cwd]);

  useEffect(() => {
    if (cwd) void fetchCtx();
  }, [cwd, fetchCtx]);

  return { data, loading, error, refresh: fetchCtx };
}

function useCardState(cwd: string | null) {
  const storageKey = cwd ? `brainTab:${cwd}:cards` : null;
  const [state, setState] = useState<Record<CardKey, boolean>>(() => {
    if (!storageKey) return DEFAULT_OPEN;
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) return { ...DEFAULT_OPEN, ...(JSON.parse(raw) as Record<CardKey, boolean>) };
    } catch {}
    return DEFAULT_OPEN;
  });
  const toggle = useCallback((key: CardKey) => {
    setState(prev => {
      const next = { ...prev, [key]: !prev[key] };
      if (storageKey) {
        try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch {}
      }
      return next;
    });
  }, [storageKey]);
  const setOpen = useCallback((key: CardKey, open: boolean) => {
    setState(prev => {
      if (prev[key] === open) return prev;
      const next = { ...prev, [key]: open };
      if (storageKey) {
        try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch {}
      }
      return next;
    });
  }, [storageKey]);
  return { state, toggle, setOpen };
}

function matchesSearch(q: string, ...fields: (string | undefined | null)[]): boolean {
  if (!q) return true;
  const needle = q.toLowerCase();
  return fields.some(f => (f ?? '').toLowerCase().includes(needle));
}

interface FileViewState {
  loading: boolean;
  content: string | null;
  error: string | null;
  truncated: boolean;
  totalLines: number;
}

function useFileContents(cwd: string) {
  const [files, setFiles] = useState<Record<string, FileViewState>>({});

  const load = useCallback(async (filePath: string) => {
    setFiles(prev => ({ ...prev, [filePath]: { loading: true, content: null, error: null, truncated: false, totalLines: 0 } }));
    try {
      const res = await fetch(`/api/brain/file?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(filePath)}`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      const json = await res.json() as { content: string; truncated: boolean; totalLines: number };
      setFiles(prev => ({ ...prev, [filePath]: { loading: false, content: json.content, error: null, truncated: json.truncated, totalLines: json.totalLines } }));
    } catch (err) {
      setFiles(prev => ({ ...prev, [filePath]: { loading: false, content: null, error: (err as Error).message, truncated: false, totalLines: 0 } }));
    }
  }, [cwd]);

  const save = useCallback(async (filePath: string, content: string): Promise<void> => {
    const res = await fetch('/api/brain/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd, path: filePath, content }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(body.error || `HTTP ${res.status}`);
    }
    const json = await res.json() as { totalLines: number };
    setFiles(prev => ({
      ...prev,
      [filePath]: {
        loading: false,
        content,
        error: null,
        truncated: false,
        totalLines: json.totalLines,
      },
    }));
  }, [cwd]);

  const remove = useCallback(async (filePath: string): Promise<void> => {
    const res = await fetch(`/api/brain/file?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(filePath)}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(body.error || `HTTP ${res.status}`);
    }
    setFiles(prev => {
      if (!(filePath in prev)) return prev;
      const next = { ...prev };
      delete next[filePath];
      return next;
    });
  }, [cwd]);

  return { files, load, save, remove };
}

type NewKind = 'memory' | 'skill' | 'agent' | 'identity';
interface NewFileRequest {
  kind: NewKind;
  name?: string;
  description?: string;
  scope?: 'project' | 'user';
  memoryType?: string;
}

async function createBrainFile(cwd: string, req: NewFileRequest): Promise<string> {
  const res = await fetch('/api/brain/new', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cwd, ...req }),
  });
  const body = await res.json().catch(() => ({ error: res.statusText })) as { path?: string; error?: string };
  if (!res.ok || !body.path) throw new Error(body.error || `HTTP ${res.status}`);
  return body.path;
}

/** Same file on any OS spelling: slashes and drive-letter case don't matter. */
function samePath(a: string, b: string): boolean {
  const n = (p: string) => p.replace(/[\\/]+/g, '/').toLowerCase();
  return n(a) === n(b);
}

export function BrainTab({ cwd }: { cwd: string }) {
  const { data, loading, error, refresh } = useBrainContext(cwd);
  const { state: cardOpen, toggle, setOpen: setCardOpen } = useCardState(cwd);
  const { files, load: loadFile, save: saveFile, remove: removeFile } = useFileContents(cwd);
  const [expandedFile, setExpandedFile] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState<NewKind | null>(null);
  /** The file just created: its row opens straight in the editor. */
  const [autoEditPath, setAutoEditPath] = useState<string | null>(null);

  const openCreate = useCallback((kind: NewKind, card: CardKey) => {
    setCardOpen(card, true);
    setCreating(prev => (prev === kind ? null : kind));
  }, [setCardOpen]);

  const createFile = useCallback(async (req: NewFileRequest) => {
    const path = await createBrainFile(cwd, req);
    setCreating(null);
    setQuery('');
    await refresh();
    setExpandedFile(prev => ({ ...prev, [path]: true }));
    setAutoEditPath(path);
    await loadFile(path);
  }, [cwd, refresh, loadFile]);

  const deleteFile = useCallback(async (filePath: string) => {
    await removeFile(filePath);
    setExpandedFile(prev => {
      if (!(filePath in prev)) return prev;
      const next = { ...prev };
      delete next[filePath];
      return next;
    });
    await refresh();
  }, [removeFile, refresh]);

  const toggleFile = useCallback((filePath: string) => {
    setExpandedFile(prev => {
      const next = { ...prev, [filePath]: !prev[filePath] };
      if (next[filePath] && !files[filePath]) {
        void loadFile(filePath);
      }
      return next;
    });
  }, [files, loadFile]);

  const counts = useMemo(() => {
    if (!data) return { identity: 0, memory: 0, hooks: 0, skills: 0, agents: 0, mcp: 0, perm: 0 };
    return {
      identity: data.identity.length,
      memory: data.memory.entries.length,
      hooks: data.hooks.length,
      skills: data.skills.length,
      agents: data.agents.length,
      mcp: data.mcpServers.length,
      perm: data.permissions.allow.length + data.permissions.deny.length,
    };
  }, [data]);

  if (loading && !data) {
    return <div className={styles.root}><div className={styles.loading}>Loading brain…</div></div>;
  }
  if (error && !data) {
    return (
      <div className={styles.root}>
        <div className={styles.errorCard}>
          Failed to load: {error}
          <div style={{ marginTop: 10 }}>
            <button className={styles.refreshBtn} onClick={() => void refresh()}>Retry</button>
          </div>
        </div>
      </div>
    );
  }
  if (!data) return null;

  const hooksByEvent: Record<string, BrainHook[]> = {};
  for (const h of data.hooks) {
    if (!hooksByEvent[h.event]) hooksByEvent[h.event] = [];
    if (matchesSearch(query, h.event, h.matcher, h.command, h.source)) hooksByEvent[h.event].push(h);
  }

  const hasProjectClaudeMd = data.identity.some(f => samePath(f.path, `${cwd}/CLAUDE.md`));
  const filteredIdentity = data.identity.filter(f => matchesSearch(query, f.path, f.firstLine));
  const filteredMemory = data.memory.entries.filter(e => matchesSearch(query, e.name, e.description, e.type, e.file));
  const filteredSkills = data.skills.filter(s => matchesSearch(query, s.name, s.description, s.source, s.path));
  const filteredAgents = data.agents.filter(s => matchesSearch(query, s.name, s.description, s.source, s.path));
  const filteredMcp = data.mcpServers.filter(s => matchesSearch(query, s.name, s.command, s.args.join(' '), s.source));
  const filteredAllow = data.permissions.allow.filter(p => matchesSearch(query, p.rule, p.source));
  const filteredDeny = data.permissions.deny.filter(p => matchesSearch(query, p.rule, p.source));

  return (
    <div className={styles.root}>
      <div className={styles.header}>
        <div className={styles.counters}>
          <span className={styles.counter}><span className={styles.counterKey}>identity</span><span className={styles.counterVal}>{counts.identity}</span></span>
          <span className={styles.counter}><span className={styles.counterKey}>mem</span><span className={styles.counterVal}>{counts.memory}</span></span>
          <span className={styles.counter}><span className={styles.counterKey}>hooks</span><span className={styles.counterVal}>{counts.hooks}</span></span>
          <span className={styles.counter}><span className={styles.counterKey}>skills</span><span className={styles.counterVal}>{counts.skills}</span></span>
          <span className={styles.counter}><span className={styles.counterKey}>agents</span><span className={styles.counterVal}>{counts.agents}</span></span>
          <span className={styles.counter}><span className={styles.counterKey}>mcp</span><span className={styles.counterVal}>{counts.mcp}</span></span>
          <span className={styles.counter}><span className={styles.counterKey}>perm</span><span className={styles.counterVal}>{counts.perm}</span></span>
        </div>
        <input
          className={styles.search}
          type="text"
          placeholder="Search brain…"
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
        <button className={styles.refreshBtn} onClick={() => void refresh()} disabled={loading}>
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>
      <div className={styles.body}>
        <Card
          title="Identity"
          count={filteredIdentity.length}
          open={cardOpen.identity}
          onToggle={() => toggle('identity')}
          action={hasProjectClaudeMd ? undefined : (
            <NewButton label="New CLAUDE.md" title="Create CLAUDE.md in this room's folder" onClick={() => openCreate('identity', 'identity')} />
          )}
        >
          {creating === 'identity' && (
            <NewFileForm kind="identity" onCancel={() => setCreating(null)} onCreate={createFile} />
          )}
          {filteredIdentity.length === 0 ? (
            <div className={styles.empty}>No CLAUDE.md files found.</div>
          ) : filteredIdentity.map(f => (
            <FileRow
              key={f.path}
              path={f.path}
              secondary={f.firstLine}
              metaRight={<span className={styles.linePill}>{f.lineCount} lines</span>}
              expanded={!!expandedFile[f.path]}
              onToggle={() => toggleFile(f.path)}
              fileState={files[f.path]}
              editable
              asMarkdown
              onSave={content => saveFile(f.path, content)}
              autoEdit={autoEditPath === f.path}
            />
          ))}
        </Card>

        <Card
          title="Memory"
          count={filteredMemory.length}
          open={cardOpen.memory}
          onToggle={() => toggle('memory')}
          action={<NewButton title="New memory note" onClick={() => openCreate('memory', 'memory')} />}
        >
          {creating === 'memory' && (
            <NewFileForm kind="memory" onCancel={() => setCreating(null)} onCreate={createFile} />
          )}
          {filteredMemory.length === 0 ? (
            <div className={styles.empty}>
              {data.memory.indexPath ? 'No memory entries.' : 'No memory directory for this project yet.'}
            </div>
          ) : filteredMemory.map(e => (
            <FileRow
              key={e.file}
              path={e.file}
              name={e.name}
              secondary={e.description}
              metaLeft={<span className={`${styles.typeBadge} ${typeBadgeClass(e.type)}`}>{e.type}</span>}
              expanded={!!expandedFile[e.file]}
              onToggle={() => toggleFile(e.file)}
              fileState={files[e.file]}
              editable
              asMarkdown
              onSave={content => saveFile(e.file, content)}
              onDelete={() => deleteFile(e.file)}
              deleteHint="Delete this memory and its MEMORY.md entry"
              autoEdit={autoEditPath === e.file}
            />
          ))}
        </Card>

        <EffortCard
          effort={data.effort}
          open={cardOpen.effort}
          onToggle={() => toggle('effort')}
        />

        <Card
          title="Hooks"
          count={Object.values(hooksByEvent).reduce((n, arr) => n + arr.length, 0)}
          open={cardOpen.hooks}
          onToggle={() => toggle('hooks')}
        >
          {Object.keys(hooksByEvent).length === 0 ? (
            <div className={styles.empty}>No hooks configured.</div>
          ) : Object.entries(hooksByEvent).map(([event, arr]) => (
            arr.length === 0 ? null : (
              <div key={event}>
                <div className={styles.groupHeader}>{event}</div>
                {arr.map((h, i) => (
                  <div key={`${event}-${i}`} className={styles.row}>
                    <span className={styles.eventBadge}>{event}</span>
                    {h.matcher ? <span className={styles.matcherText}>{h.matcher}</span> : <span className={styles.matcherText}>*</span>}
                    <span className={styles.rowCmd} title={h.command}>{h.command}</span>
                  </div>
                ))}
              </div>
            )
          ))}
        </Card>

        <Card
          title="Skills"
          count={filteredSkills.length}
          open={cardOpen.skills}
          onToggle={() => toggle('skills')}
          action={<NewButton title="New skill" onClick={() => openCreate('skill', 'skills')} />}
        >
          {creating === 'skill' && (
            <NewFileForm kind="skill" onCancel={() => setCreating(null)} onCreate={createFile} />
          )}
          {filteredSkills.length === 0 ? (
            <div className={styles.empty}>No skills found.</div>
          ) : filteredSkills.map(s => (
            <FileRow
              key={s.path}
              path={s.path}
              name={s.name}
              secondary={s.description}
              metaLeft={<span className={styles.sourceBadge}>{s.source}</span>}
              metaRight={s.source === 'plugin' ? undefined : <CopyButton text={`/${s.name}`} />}
              expanded={!!expandedFile[s.path]}
              onToggle={() => toggleFile(s.path)}
              fileState={files[s.path]}
              editable={s.source !== 'plugin'}
              asMarkdown
              onSave={content => saveFile(s.path, content)}
              onDelete={s.source === 'plugin' ? undefined : () => deleteFile(s.path)}
              deleteHint="Delete this skill's SKILL.md"
              autoEdit={autoEditPath === s.path}
            />
          ))}
        </Card>

        <Card
          title="Agents"
          count={filteredAgents.length}
          open={cardOpen.agents}
          onToggle={() => toggle('agents')}
          action={<NewButton title="New agent" onClick={() => openCreate('agent', 'agents')} />}
        >
          {creating === 'agent' && (
            <NewFileForm kind="agent" onCancel={() => setCreating(null)} onCreate={createFile} />
          )}
          {filteredAgents.length === 0 ? (
            <div className={styles.empty}>No agents found.</div>
          ) : filteredAgents.map(a => (
            <FileRow
              key={a.path}
              path={a.path}
              name={a.name}
              secondary={a.description}
              metaLeft={<span className={styles.sourceBadge}>{a.source}</span>}
              expanded={!!expandedFile[a.path]}
              onToggle={() => toggleFile(a.path)}
              fileState={files[a.path]}
              editable
              asMarkdown
              onSave={content => saveFile(a.path, content)}
              onDelete={() => deleteFile(a.path)}
              deleteHint="Delete this agent file"
              autoEdit={autoEditPath === a.path}
            />
          ))}
        </Card>

        <Card
          title="MCP servers"
          count={filteredMcp.length}
          open={cardOpen.mcp}
          onToggle={() => toggle('mcp')}
        >
          {filteredMcp.length === 0 ? (
            <div className={styles.empty}>No MCP servers configured.</div>
          ) : filteredMcp.map(s => (
            <div key={s.name} className={styles.row}>
              <span className={styles.rowName}>{s.name}</span>
              <span className={styles.rowCmd} title={`${s.command ?? ''} ${s.args.join(' ')}`}>
                {s.command ?? ''} {s.args.join(' ')}
              </span>
            </div>
          ))}
        </Card>

        <Card
          title="Permissions"
          count={filteredAllow.length + filteredDeny.length}
          open={cardOpen.permissions}
          onToggle={() => toggle('permissions')}
        >
          {(filteredAllow.length + filteredDeny.length) === 0 ? (
            <div className={styles.empty}>No permission rules.</div>
          ) : (
            <>
              {filteredAllow.length > 0 && (
                <>
                  <div className={`${styles.permSectionHeader} ${styles.permAllow}`}>Allow ({filteredAllow.length})</div>
                  {filteredAllow.map((p, i) => (
                    <div key={`a-${i}`} className={styles.row}>
                      <span className={styles.rowCmd} style={{ color: '#bfe8bf' }}>{p.rule}</span>
                      <span className={styles.rowPath} title={p.source}>{p.source}</span>
                    </div>
                  ))}
                </>
              )}
              {filteredDeny.length > 0 && (
                <>
                  <div className={`${styles.permSectionHeader} ${styles.permDeny}`}>Deny ({filteredDeny.length})</div>
                  {filteredDeny.map((p, i) => (
                    <div key={`d-${i}`} className={styles.row}>
                      <span className={styles.rowCmd} style={{ color: '#f0bfbf' }}>{p.rule}</span>
                      <span className={styles.rowPath} title={p.source}>{p.source}</span>
                    </div>
                  ))}
                </>
              )}
            </>
          )}
        </Card>
      </div>
    </div>
  );
}

function Card({ title, count, open, onToggle, action, children }: {
  title: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className={`${styles.card} ${open ? styles.cardOpen : ''}`}>
      <div className={styles.cardHeader} onClick={onToggle}>
        <span className={styles.cardTitle}>{title}</span>
        {action}
        <span className={styles.cardCount}>{count}</span>
        <span className={styles.chevron}>▶</span>
      </div>
      {open && <div className={styles.cardBody}>{children}</div>}
    </div>
  );
}

function NewButton({ label = 'New', title, onClick }: { label?: string; title: string; onClick: () => void }) {
  return (
    <button
      type="button"
      className={styles.newBtn}
      title={title}
      onClick={e => { e.stopPropagation(); onClick(); }}
    >
      <span className={styles.newBtnPlus} aria-hidden>+</span>{label}
    </button>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={styles.refreshBtn}
      style={{ padding: '2px 8px', fontSize: 11 }}
      title={`Copy ${text}`}
      onClick={e => {
        e.stopPropagation();
        navigator.clipboard.writeText(text).catch(() => {});
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

const NEW_FORM_COPY: Record<NewKind, { name: string; desc: string; hint: string }> = {
  memory: { name: 'Title, e.g. Prefers terse replies', desc: 'One-line hook shown in MEMORY.md', hint: 'Saved to this project\'s memory folder and listed in MEMORY.md.' },
  skill: { name: 'Skill name, e.g. deploy-prod', desc: 'When should the agent use it?', hint: 'Creates .claude/skills/<name>/SKILL.md.' },
  agent: { name: 'Agent name, e.g. reviewer', desc: 'When should it be delegated to?', hint: 'Creates .claude/agents/<name>.md.' },
  identity: { name: '', desc: 'What is this project? (one line)', hint: 'Creates CLAUDE.md in the room folder.' },
};

function NewFileForm({ kind, onCreate, onCancel }: {
  kind: NewKind;
  onCreate: (req: NewFileRequest) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [scope, setScope] = useState<'project' | 'user'>('project');
  const [memoryType, setMemoryType] = useState('project');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copy = NEW_FORM_COPY[kind];
  const needsName = kind !== 'identity';
  const canSubmit = !busy && (!needsName || name.trim().length > 0);

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      await onCreate({ kind, name: name.trim(), description: description.trim(), scope, memoryType });
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') { e.preventDefault(); void submit(); }
    if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
  };

  return (
    <div className={styles.newForm} onKeyDown={onKeyDown}>
      <div className={styles.newFormFields}>
        {needsName && (
          <input
            className={styles.newInput}
            autoFocus
            placeholder={copy.name}
            value={name}
            onChange={e => setName(e.target.value)}
          />
        )}
        <input
          className={styles.newInput}
          autoFocus={!needsName}
          placeholder={copy.desc}
          value={description}
          onChange={e => setDescription(e.target.value)}
        />
      </div>
      <div className={styles.newFormBar}>
        {kind === 'memory' && (
          <div className={styles.segmented} role="radiogroup" aria-label="Memory type">
            {(['user', 'feedback', 'project', 'reference'] as const).map(t => (
              <button
                key={t}
                type="button"
                role="radio"
                aria-checked={memoryType === t}
                className={`${styles.segment} ${memoryType === t ? styles.segmentOn : ''}`}
                onClick={() => setMemoryType(t)}
              >
                {t}
              </button>
            ))}
          </div>
        )}
        {(kind === 'skill' || kind === 'agent') && (
          <div className={styles.segmented} role="radiogroup" aria-label="Scope">
            {(['project', 'user'] as const).map(s => (
              <button
                key={s}
                type="button"
                role="radio"
                aria-checked={scope === s}
                title={s === 'project' ? 'This room\'s .claude folder' : 'Your ~/.claude folder (all projects)'}
                className={`${styles.segment} ${scope === s ? styles.segmentOn : ''}`}
                onClick={() => setScope(s)}
              >
                {s}
              </button>
            ))}
          </div>
        )}
        <span className={error ? styles.editError : styles.newHint}>{error ? `Error: ${error}` : copy.hint}</span>
        <button type="button" className={styles.refreshBtn} onClick={onCancel} disabled={busy}>Cancel</button>
        <button type="button" className={styles.createBtn} onClick={() => void submit()} disabled={!canSubmit}>
          {busy ? 'Creating…' : 'Create'}
        </button>
      </div>
    </div>
  );
}

function EffortCard({ effort, open, onToggle }: {
  effort: BrainEffort;
  open: boolean;
  onToggle: () => void;
}) {
  const hasProjectOverride = effort.project.value !== null;
  const effective = effort.effective;
  return (
    <div className={`${styles.card} ${open ? styles.cardOpen : ''}`}>
      <div className={styles.cardHeader} onClick={onToggle}>
        <span className={styles.cardTitle}>Effort</span>
        <span className={styles.cardCount}>{effective ?? '—'}</span>
        <span className={styles.chevron}>▶</span>
      </div>
      {open && (
        <div className={styles.cardBody}>
          <div className={styles.effortEffective}>
            <span className={styles.effortEffectiveLabel}>Effective</span>
            <span className={`${styles.effortChip} ${effective ? '' : styles.effortChipEmpty}`}>
              {effective ?? '—'}
            </span>
          </div>
          <div className={`${styles.effortRow} ${hasProjectOverride ? styles.effortRowDim : ''}`}>
            <span className={styles.effortRowLabel}>Global</span>
            <span className={`${styles.effortValue} ${effort.global.value ? '' : styles.effortValueEmpty}`}>
              {effort.global.value ?? '—'}
            </span>
            <span className={styles.effortSource} title={effort.global.source ?? ''}>
              {effort.global.source ?? ''}
            </span>
          </div>
          <div className={styles.effortRow}>
            <span className={styles.effortRowLabel}>Project</span>
            <span className={`${styles.effortValue} ${effort.project.value ? '' : styles.effortValueEmpty}`}>
              {effort.project.value ?? '—'}
            </span>
            <span className={styles.effortSource} title={effort.project.source ?? ''}>
              {effort.project.source ?? ''}
            </span>
          </div>
          {effective === null && (
            <div className={styles.effortCaption}>No effort level configured.</div>
          )}
        </div>
      )}
    </div>
  );
}

const BRAIN_AUTOSAVE_MS = 800;
const BRAIN_EDIT_MODE_KEY = 'overlord.brainEditMode';
const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
type BrainEditMode = 'rich' | 'markdown';
function loadBrainEditMode(): BrainEditMode {
  try { return localStorage.getItem(BRAIN_EDIT_MODE_KEY) === 'markdown' ? 'markdown' : 'rich'; } catch { return 'rich'; }
}

function FileRow({ path, name, secondary, metaLeft, metaRight, expanded, onToggle, fileState, editable, onSave, onDelete, deleteHint, asMarkdown, autoEdit }: {
  path: string;
  name?: string;
  secondary?: string;
  metaLeft?: React.ReactNode;
  metaRight?: React.ReactNode;
  expanded: boolean;
  onToggle: () => void;
  fileState: FileViewState | undefined;
  editable?: boolean;
  onSave?: (content: string) => Promise<void>;
  onDelete?: () => Promise<void>;
  deleteHint?: string;
  asMarkdown?: boolean;
  /** Open the editor as soon as the content arrives (a file just created). */
  autoEdit?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [editMode, setEditMode] = useState<BrainEditMode>(loadBrainEditMode);
  // Autosave: what is on disk, and the debounce in flight.
  const savedRef = useRef('');
  const draftRef = useRef('');
  draftRef.current = draft;
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [armed, setArmed] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const persist = useCallback(async (value: string) => {
    if (!onSave || value === savedRef.current) return;
    setSaving(true);
    setSaveError(null);
    try {
      await onSave(value);
      savedRef.current = value;
    } catch (err) {
      setSaveError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }, [onSave]);

  const flushSave = useCallback(() => {
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    if (draftRef.current !== savedRef.current) void persist(draftRef.current);
  }, [persist]);

  useEffect(() => {
    if (!editing || draft === savedRef.current) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => { saveTimer.current = null; void persist(draft); }, BRAIN_AUTOSAVE_MS);
  }, [draft, editing, persist]);

  // Leaving the row (collapse / unmount) saves what is pending.
  const flushRef = useRef(flushSave);
  flushRef.current = flushSave;
  useEffect(() => () => flushRef.current(), []);

  useEffect(() => {
    if (!expanded) {
      if (editing) flushSave();
      setEditing(false);
      setSaveError(null);
      setArmed(false);
      setDeleteError(null);
    }
  }, [expanded]);

  const content = fileState?.content ?? null;
  const canEdit = !!editable && !!onSave && !fileState?.loading && !fileState?.error && content !== null && !fileState?.truncated;

  const autoEdited = useRef(false);
  useEffect(() => {
    if (!autoEdit || autoEdited.current || !canEdit || editing) return;
    autoEdited.current = true;
    setDraft(content ?? '');
    savedRef.current = content ?? '';
    setSaveError(null);
    setEditing(true);
  }, [autoEdit, canEdit, content, editing]);

  const startEdit = (e: React.MouseEvent) => {
    e.stopPropagation();
    setDraft(content ?? '');
    savedRef.current = content ?? '';
    setSaveError(null);
    setEditing(true);
  };

  const finishEdit = () => {
    flushSave();
    setEditing(false);
  };

  const switchEditMode = (next: BrainEditMode) => {
    setEditMode(next);
    try { localStorage.setItem(BRAIN_EDIT_MODE_KEY, next); } catch { /* per-viewer convenience */ }
  };

  // Rich mode edits the body only; the frontmatter (memory metadata) is kept verbatim.
  const frontmatter = draft.match(FRONTMATTER_RE)?.[0] ?? '';
  const body = draft.slice(frontmatter.length);

  const commitDelete = async () => {
    if (!onDelete) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await onDelete();
    } catch (err) {
      setDeleteError((err as Error).message);
      setDeleting(false);
      setArmed(false);
    }
    // On success the row unmounts with its parent list — no state reset needed.
  };

  return (
    <>
      <div className={`${styles.row} ${styles.rowClickable}`} onClick={onToggle}>
        {metaLeft}
        {name && <span className={styles.rowName}>{name}</span>}
        {secondary && <span className={styles.rowDesc}>{secondary}</span>}
        {!name && !secondary && <span className={styles.rowPath} title={path}>{path}</span>}
        {name && <span className={styles.rowPath} title={path}>{path}</span>}
        {metaRight}
      </div>
      {expanded && (
        <div className={styles.fileExpansion}>
          {fileState?.loading && <div className={styles.empty}>Loading…</div>}
          {fileState?.error && <div className={styles.empty} style={{ color: '#ff8888' }}>Error: {fileState.error}</div>}
          {content !== null && !editing && (
            <>
              {(canEdit || onDelete) && (
                <div className={styles.editActions}>
                  {deleteError && <span className={styles.editError}>Error: {deleteError}</span>}
                  {canEdit && <button className={styles.refreshBtn} onClick={startEdit}>Edit</button>}
                  {onDelete && (armed ? (
                    <>
                      <button
                        className={styles.refreshBtn}
                        onClick={e => { e.stopPropagation(); setArmed(false); }}
                        disabled={deleting}
                      >
                        Cancel
                      </button>
                      <button
                        className={`${styles.deleteBtn} ${styles.deleteBtnArmed}`}
                        onClick={e => { e.stopPropagation(); void commitDelete(); }}
                        disabled={deleting}
                      >
                        {deleting ? 'Deleting…' : 'Delete permanently'}
                      </button>
                    </>
                  ) : (
                    <button
                      className={styles.deleteBtn}
                      title={deleteHint}
                      onClick={e => { e.stopPropagation(); setDeleteError(null); setArmed(true); }}
                    >
                      Delete
                    </button>
                  ))}
                </div>
              )}
              {asMarkdown ? (
                <div
                  className={styles.markdownContent}
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(stripFrontmatter(content)) }}
                />
              ) : (
                <pre className={styles.fileContent}>{content}</pre>
              )}
              {fileState?.truncated && (
                <div className={styles.truncNote}>
                  Showing first 500 of {fileState.totalLines} lines. Editing disabled while truncated.
                </div>
              )}
            </>
          )}
          {content !== null && editing && (
            <>
              <div className={styles.editActions}>
                {saveError
                  ? <span className={styles.editError}>Error: {saveError}</span>
                  : <span className={styles.editStatus}>{saving ? 'Saving…' : draft === savedRef.current ? 'Saved' : 'Unsaved'}</span>}
                <button className={`${styles.refreshBtn} ${editMode === 'rich' ? styles.modeOn : ''}`} onClick={() => switchEditMode('rich')}>Rich</button>
                <button className={`${styles.refreshBtn} ${editMode === 'markdown' ? styles.modeOn : ''}`} onClick={() => switchEditMode('markdown')}>Markdown</button>
                <button className={styles.refreshBtn} onClick={finishEdit}>Done</button>
              </div>
              {editMode === 'rich' ? (
                <div className={styles.richEdit} onBlur={flushSave}>
                  <RichMarkdownPane
                    content={body}
                    onChange={md => setDraft(frontmatter + md)}
                    placeholder="Empty file"
                  />
                </div>
              ) : (
                <textarea
                  className={styles.editTextarea}
                  value={draft}
                  onChange={e => setDraft(e.target.value)}
                  onBlur={flushSave}
                  spellCheck={false}
                />
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}

function typeBadgeClass(type: MemoryType): string {
  switch (type) {
    case 'user': return styles.typeUser;
    case 'feedback': return styles.typeFeedback;
    case 'project': return styles.typeProject;
    case 'reference': return styles.typeReference;
    default: return styles.typeUnknown;
  }
}
