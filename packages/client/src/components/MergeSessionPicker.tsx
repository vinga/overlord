import React, { useEffect, useRef, useState } from 'react';
import { mergeSession } from '../lib/sessionContinuation';

interface Target { sessionId: string; overlordId: string; name: string; provider: string; cwd: string; room: string; state: string }
export function MergeSessionPicker({ sourceId, onBack, onDone }: { sourceId: string; onBack: () => void; onDone: () => void }) {
  const [targets, setTargets] = useState<Target[] | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  useEffect(() => {
    let cancelled = false;
    void fetch(`/api/sessions/${encodeURIComponent(sourceId)}/merge-targets`).then(async response => {
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Could not load conversations');
      if (!cancelled) setTargets(data.sessions ?? []);
    }).catch(error => { if (!cancelled) setError((error as Error).message); });
    return () => { cancelled = true; };
  }, [sourceId]);
  const choose = async (id: string) => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(null);
    try { await mergeSession(sourceId, id); onDone(); }
    catch (error) { setError((error as Error).message); }
    finally { inFlight.current = false; setBusy(false); }
  };
  const filtered = targets?.filter(t => [t.name, t.provider, t.cwd, t.room].join(' ').toLowerCase().includes(query.toLowerCase()));
  const button: React.CSSProperties = { display: 'block', width: '100%', textAlign: 'left', padding: '8px 12px',
    background: 'transparent', color: 'rgba(255,255,255,0.8)', border: 0, borderRadius: 5, cursor: busy ? 'wait' : 'pointer', fontSize: 13 };
  return <div style={{ width: 300, fontFamily: 'Inter, sans-serif' }}>
    <button style={button} disabled={busy} onClick={onBack}>← Merge conversation…</button>
    <p style={{ margin: '4px 12px 10px', fontSize: 12, lineHeight: 1.5, color: 'rgba(255,255,255,0.55)' }}>
      Choose a conversation. A context message will be added to its draft for you to review and send. Resume a closed session before sending.
    </p>
    <input autoFocus aria-label="Search conversations" placeholder="Search name, agent or folder…" value={query}
      disabled={busy} onChange={e => setQuery(e.target.value)}
      style={{ width: 'calc(100% - 24px)', boxSizing: 'border-box', margin: '0 12px 8px', padding: 8, background: 'rgba(255,255,255,0.06)',
        color: '#fff', border: '1px solid rgba(255,255,255,0.15)', borderRadius: 5 }} />
    <div style={{ maxHeight: 250, overflowY: 'auto' }}>
      {filtered?.map(t => <button key={t.overlordId} style={button} disabled={busy} title={t.cwd} onClick={() => void choose(t.sessionId)}>
        <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.name}</span>
        <span style={{ display: 'block', marginTop: 3, fontSize: 11, color: 'rgba(255,255,255,0.45)' }}>{t.provider} · {t.room} · {t.state}</span>
      </button>)}
    </div>
    {!targets && !error && <div role="status" style={{ padding: 12 }}>Loading conversations…</div>}
    {filtered?.length === 0 && <div style={{ padding: 12, fontSize: 12 }}>No matching conversations</div>}
    {busy && <div role="status" style={{ padding: 12, fontSize: 12 }}>Preparing context…</div>}
    {error && <div role="alert" style={{ padding: 12, fontSize: 12, color: '#ff6b6b' }}>{error}</div>}
  </div>;
}
