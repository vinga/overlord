import { readContextLayout, setContextLayout } from '../hooks/useContextLayout';
import { VIEW_FOCUS_EVENT } from './viewMarker';

/** `ovr view set <id> … --title "T"` inside a Bash command → the views it
 *  pushed, so the feed can show a chip that brings the view back. */
export interface ViewRef { id: string; title?: string }

const SET_RE = /(?:^|[\s;|&(`])(?:[\w./~-]*\/)?ovr\s+view\s+set\s+([\w.-]{1,40})\b([^\n;|&]*)/g;
const TITLE_RE = /--title(?:=|\s+)(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/;

export function viewSetsInCommand(command: string | undefined): ViewRef[] {
  if (!command || !command.includes('view')) return [];
  const out: ViewRef[] = [];
  for (const m of command.matchAll(SET_RE)) {
    const t = m[2].match(TITLE_RE);
    const title = (t?.[1]?.replace(/\\(.)/g, '$1') ?? t?.[2] ?? t?.[3])?.trim();
    // A shell variable is no title anyone can read.
    const ref: ViewRef = { id: m[1], ...(title && !title.startsWith('$') ? { title } : {}) };
    const at = out.findIndex(r => r.id === ref.id);
    if (at >= 0) out[at] = ref; else out.push(ref);
  }
  return out;
}

/** The Bash command of a tool row (its input JSON), or undefined. */
export function bashCommand(tool: { toolName?: string; inputJson?: string }): string | undefined {
  if (tool.toolName !== 'Bash' || !tool.inputJson) return undefined;
  try { return (JSON.parse(tool.inputJson) as { command?: string }).command; } catch { return undefined; }
}

/** A "show" click on a view chip or stub: bring the column back if hidden,
 *  restore a closed view (its closed copy, else the newest marker block in the
 *  messages), then open and scroll to it. A view with nothing to restore marks
 *  the button "no longer available" for a moment. */
export async function showOrRestoreView(
  viewId: string,
  ctx: { overlordId?: string; views?: ReadonlyArray<{ surfaceId: string }> },
  button?: Element | null,
  opts: { focus?: boolean } = {},
): Promise<'shown' | 'restored' | 'gone'> {
  if (readContextLayout() === 'main') setContextLayout('split');
  const focus = () => { if (opts.focus !== false) window.dispatchEvent(new CustomEvent(VIEW_FOCUS_EVENT, { detail: { surfaceId: viewId } })); };
  if (!ctx.overlordId || ctx.views?.some(v => v.surfaceId === viewId)) { focus(); return 'shown'; }
  let ok = false;
  try {
    const res = await fetch('/api/views/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ overlordId: ctx.overlordId, surfaceId: viewId, fromMessage: true }),
    });
    ok = res.ok;
  } catch { /* offline: same as gone */ }
  if (!ok) { markGone(button); return 'gone'; }
  // The snapshot brings the view back; focus once its card is on screen.
  for (let i = 0; i < 20 && !document.querySelector(`[data-view-card="${CSS.escape(viewId)}"]`); i++) {
    await new Promise(r => setTimeout(r, 150));
  }
  focus();
  return 'restored';
}

function markGone(button?: Element | null): void {
  const btn = button?.closest('[data-view-go]') as HTMLElement | null;
  if (!btn || btn.classList.contains('viewChipGone')) return;
  const label = btn.querySelector('.viewChipGo, .viewStubGo') ?? btn;
  const before = label.textContent;
  btn.classList.add('viewChipGone');
  label.textContent = 'no longer available';
  setTimeout(() => { btn.classList.remove('viewChipGone'); label.textContent = before; }, 2500);
}
