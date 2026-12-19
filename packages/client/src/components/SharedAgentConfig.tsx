import { useEffect, useState } from 'react';

/** Server shape: GET /api/shared-agent-config (session/sharedAgentConfig.ts). */
interface FolderStatus { root: string; linked: string[]; skipped: { path: string; reason: string }[] }
interface GlobalStatus { codexFallback: string; codexSkills: string; agySkills: string }
interface Status { enabled: boolean; global: GlobalStatus | null; folders: FolderStatus[] }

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
      <span className={labelClass}>Agent rules</span>
      {ok
        ? <span>Shared with Codex &amp; Antigravity</span>
        : <span className={mutedClass}>Partly shared — {f.skipped[0].reason}</span>}
    </div>
  );
}

/** Settings → Integrations → Agent rules: what the boot step did. */
export function SharedAgentGlobalStatus({ enabled }: { enabled: boolean }) {
  const st = useSharedAgentStatus(undefined, enabled);
  if (!enabled) return null;
  const g = st?.global;
  const style = { margin: '6px 0 0', fontSize: 13, color: 'var(--text-secondary, rgba(235,235,245,0.7))' } as const;
  if (!g) return <p style={style}>Applies at the next server start.</p>;
  const say = (v: string, none: string) => (v.startsWith('no-') ? none : v);
  return (
    <div style={style}>
      <div>Codex reads CLAUDE.md: {say(g.codexFallback, 'Codex not installed')}</div>
      <div>Codex user skills: {say(g.codexSkills, 'Codex not installed')}</div>
      <div>Antigravity user skills: {say(g.agySkills, 'Antigravity not installed')}</div>
      <div style={{ marginTop: 4 }}>{st.folders.length} folder(s) linked since the server started.</div>
    </div>
  );
}
