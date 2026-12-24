import { useEffect, useState } from 'react';

/** Server shape: GET /api/shared-agent-config (session/sharedAgentConfig.ts). */
interface FolderStatus { root: string; linked: string[]; skipped: { path: string; reason: string }[] }
interface GlobalStatus { codexFallback: string; codexSkills: string; agySkills: string }
interface Status { enabled: boolean; global: GlobalStatus | null; folders: FolderStatus[]; skillIssues?: { path: string; reason: string }[] }

function useSharedAgentStatus(cwd?: string, refreshKey?: unknown): Status | null {
  const [st, setSt] = useState<Status | null>(null);
  useEffect(() => {
    let alive = true;
    const q = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
    fetch(`/api/shared-agent-config${q}`).then(r => (r.ok ? r.json() : null)).then(d => { if (alive) setSt(d); }).catch(() => {});
    return () => { alive = false; };
  }, [cwd, refreshKey]);
  return st;
}

/**
 * Room context row: whether Codex / Antigravity read this folder's CLAUDE.md
 * and .claude/skills. Hidden until Overlord has spawned one of them here.
 */
export function SharedAgentRow({ cwd, fieldClass, labelClass, mutedClass }: {
  cwd: string; fieldClass: string; labelClass: string; mutedClass: string;
}) {
  const st = useSharedAgentStatus(cwd);
  const f = st?.enabled ? st.folders[0] : undefined;
  if (!f || (!f.linked.length && !f.skipped.length)) return null;
  const ok = f.skipped.length === 0;
  const detail = [
    ...f.linked.map(l => `shared: ${l}`),
    ...f.skipped.map(s => `not shared: ${s.path} — ${s.reason}`),
  ].join('\n');
  return (
    <div className={fieldClass} title={`CLAUDE.md and .claude/skills, read by Codex and Antigravity too.\n${detail}`}>
      <span className={labelClass}>Agents</span>
      {ok
        ? <span>Rules &amp; skills shared</span>
        : <span className={mutedClass}>Partly shared</span>}
    </div>
  );
}

/** One boot-step result, in words: "written"/"unchanged"/"linked …" all mean done. */
function stepText(v: string, agent: string): string {
  if (v.startsWith('no-')) return `${agent} not installed`;
  if (v.startsWith('skipped') || v.startsWith('error')) return v.replace(/^skipped: /, 'Skipped — ');
  const taken = v.match(/(\d+) skipped/);
  return taken ? `Yes (${taken[1]} name(s) already taken)` : 'Yes';
}

/** Settings → Integrations → Agent Rules: what the boot step did, and skills others drop. */
export function SharedAgentGlobalStatus({ enabled }: { enabled: boolean }) {
  const st = useSharedAgentStatus(undefined, enabled);
  if (!enabled) return null;
  const g = st?.global;
  const style = { margin: '10px 0 0', fontSize: 13, lineHeight: 1.6, color: 'var(--text-secondary, rgba(235,235,245,0.7))' } as const;
  if (!g) return <p style={style}>Applies at the next server start.</p>;
  const issues = st?.skillIssues ?? [];
  return (
    <div style={style}>
      <div>Codex reads CLAUDE.md: {stepText(g.codexFallback, 'Codex')}</div>
      <div>Codex sees ~/.claude/skills: {stepText(g.codexSkills, 'Codex')}</div>
      <div>Antigravity sees ~/.claude/skills: {stepText(g.agySkills, 'Antigravity')}</div>
      {issues.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <div>Skills Codex and Antigravity will not load (Claude does):</div>
          {issues.map(i => <div key={i.path} title={i.path}>· {i.path.split(/[\\/]/).slice(-2, -1)[0]} — {i.reason}</div>)}
        </div>
      )}
    </div>
  );
}
