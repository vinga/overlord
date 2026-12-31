import React, { useEffect, useRef, useState } from 'react';
import { takeOverSession } from '../lib/sessionContinuation';
import { MenuItem, MenuDivider, ICONS } from './DeskMenu';

interface Source { sessionId: string; overlordId: string; name: string; provider: string; cwd: string; room: string; roomId: string; state: string }
interface SourceRoom { id: string; name: string; sessions: Source[] }

const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode' };

/** Rooms in sidebar order, the current one first; live sessions before closed ones. */
function groupByRoom(sources: Source[], currentRoomId?: string): SourceRoom[] {
  const rooms = new Map<string, SourceRoom>();
  for (const s of sources) {
    let room = rooms.get(s.roomId);
    if (!room) rooms.set(s.roomId, room = { id: s.roomId, name: s.room, sessions: [] });
    room.sessions.push(s);
  }
  const closed = (s: Source) => Number(s.state === 'closed');
  for (const room of rooms.values()) room.sessions.sort((a, b) => closed(a) - closed(b));
  return [...rooms.values()].sort((a, b) => Number(b.id === currentRoomId) - Number(a.id === currentRoomId));
}

/** "Take over from…": room → session. The picked session's work continues in `targetId`, at once. */
export function TakeOverPicker({ targetId, closed, onBack, onDone }: { targetId: string; closed: boolean; onBack: () => void; onDone: () => void }) {
  const [rooms, setRooms] = useState<SourceRoom[] | null>(null);
  const [currentRoomId, setCurrentRoomId] = useState<string>();
  const [roomId, setRoomId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  useEffect(() => {
    let cancelled = false;
    void fetch(`/api/sessions/${encodeURIComponent(targetId)}/merge-targets`).then(async response => {
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Could not load sessions');
      if (cancelled) return;
      setRooms(groupByRoom(data.sessions ?? [], data.currentRoomId));
      setCurrentRoomId(data.currentRoomId);
    }).catch(error => { if (!cancelled) setError((error as Error).message); });
    return () => { cancelled = true; };
  }, [targetId]);
  const choose = async (id: string) => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(null);
    try { await takeOverSession(targetId, id); onDone(); }
    catch (error) { setError((error as Error).message); }
    finally { inFlight.current = false; setBusy(false); }
  };
  const stop = (fn: () => void) => (e: React.MouseEvent) => { e.stopPropagation(); fn(); };

  const room = rooms?.find(r => r.id === roomId);
  const q = query.trim().toLowerCase();
  const found = !room && q
    ? (rooms ?? []).flatMap(r => r.sessions).filter(s => [s.name, s.provider, s.cwd, s.room].join(' ').toLowerCase().includes(q))
    : null;
  const sessions = room?.sessions ?? found;
  const note: React.CSSProperties = { padding: '6px 12px', fontSize: 12, lineHeight: 1.5, color: 'rgba(255,255,255,0.55)' };
  return <div style={{ width: 300, fontFamily: 'Inter, sans-serif' }}>
    <MenuItem icon={ICONS.back} label={room ? room.name : 'Take over from…'} disabled={busy} onClick={stop(room ? () => setRoomId(null) : onBack)} />
    <MenuDivider />
    {!room && <>
      <div style={note}>
        This session continues the work of the one you pick{closed ? ', and is reopened first' : ''}. The other session stays as it is.
      </div>
      <input autoFocus aria-label="Search sessions" placeholder="Search all rooms…" value={query} disabled={busy}
        onChange={e => setQuery(e.target.value)}
        style={{ width: 'calc(100% - 24px)', boxSizing: 'border-box', margin: '4px 12px 8px', padding: 8, fontSize: 13, fontFamily: 'inherit',
          background: 'rgba(255,255,255,0.06)', color: '#fff', border: '1px solid rgba(255,255,255,0.15)', borderRadius: 5 }} />
    </>}
    <div style={{ maxHeight: 280, overflowY: 'auto' }}>
      {sessions
        ? sessions.map(s => <SessionRow key={s.overlordId} source={s} showRoom={!room} disabled={busy} onClick={stop(() => void choose(s.sessionId))} />)
        : rooms?.map(r => <MenuItem key={r.id} icon={ICONS.room} label={r.name} title={r.sessions[0]?.cwd} disabled={busy}
            hint={r.id === currentRoomId ? `this room · ${r.sessions.length}` : String(r.sessions.length)} onClick={stop(() => setRoomId(r.id))} />)}
    </div>
    {!rooms && !error && <div role="status" style={note}>Loading…</div>}
    {rooms?.length === 0 && <div style={note}>No other sessions</div>}
    {!!rooms?.length && found?.length === 0 && <div style={note}>No matching sessions</div>}
    {busy && <div role="status" style={note}>{closed ? 'Reopening this session…' : 'Taking over…'}</div>}
    {error && <div role="alert" style={{ ...note, color: '#ff6b6b' }}>{error}</div>}
  </div>;
}

function SessionRow({ source, showRoom, disabled, onClick }: { source: Source; showRoom: boolean; disabled: boolean; onClick: (e: React.MouseEvent) => void }) {
  const meta = [PROVIDER_NAMES[source.provider] ?? source.provider, ...(showRoom ? [source.room] : []), source.state];
  return <button type="button" role="menuitem" title={source.cwd} disabled={disabled} onClick={onClick}
    onMouseEnter={e => { e.currentTarget.style.background = 'rgba(148,163,184,0.15)'; }}
    onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
    style={{ display: 'block', width: '100%', textAlign: 'left', padding: '7px 12px', background: 'transparent', border: 0, borderRadius: 5,
      color: 'rgba(255,255,255,0.8)', fontSize: 13, fontFamily: 'inherit', cursor: disabled ? 'wait' : 'pointer', opacity: disabled ? 0.5 : 1 }}>
    <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{source.name}</span>
    <span style={{ display: 'block', marginTop: 3, fontSize: 11, color: 'rgba(255,255,255,0.5)' }}>{meta.join(' · ')}</span>
  </button>;
}
