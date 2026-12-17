/**
 * View markers in an agent's message (server: session/viewMarker.ts — keep the
 * regexes in step):
 *
 *   <!--ovr:view decisions title="Decisions" attention-->
 *   …markdown…
 *   <!--/ovr:view-->
 *
 * The block lives in the right column as a view; the conversation shows a
 * one-line stub that expands the original block in place.
 */
export type ViewSegment =
  | { kind: 'text'; text: string }
  | { kind: 'view'; surfaceId: string; title: string; text: string };

const OPEN_RE = /^[ \t]*<!--\s*ovr:view\s+([\w.-]{1,40})((?:\s+[^>]*?)?)\s*-->[ \t]*$/;
const CLOSE_RE = /^[ \t]*<!--\s*\/ovr:view\s*-->[ \t]*$/;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;

/** Split a message into plain text and marked blocks. Markers in code fences
 *  and unclosed markers stay text (their marker lines are dropped from view). */
export function splitViewBlocks(text: string): ViewSegment[] {
  if (!text.includes('ovr:view')) return [{ kind: 'text', text }];
  const out: ViewSegment[] = [];
  let plain: string[] = [];
  let fence: string | null = null;
  let open: { surfaceId: string; title: string; lines: string[] } | null = null;
  const closesFence = (f: string | undefined) => !!f && !!fence && f[0] === fence[0] && f.length >= fence.length;
  const flush = () => { if (plain.length) { out.push({ kind: 'text', text: plain.join('\n') }); plain = []; } };
  for (const line of text.split(/\r?\n/)) {
    const f = line.match(FENCE_RE)?.[1];
    const sink = open ? open.lines : plain;
    if (fence) { if (closesFence(f)) fence = null; sink.push(line); continue; }
    if (f) { fence = f; sink.push(line); continue; }
    if (!open) {
      const m = line.match(OPEN_RE);
      if (m) open = { surfaceId: m[1], title: m[2]?.match(/\btitle\s*=\s*"([^"]*)"/)?.[1]?.trim() || m[1], lines: [] };
      else if (!CLOSE_RE.test(line)) plain.push(line);
      continue;
    }
    if (CLOSE_RE.test(line)) {
      const body = open.lines.join('\n').trim();
      if (body) { flush(); out.push({ kind: 'view', surfaceId: open.surfaceId, title: open.title, text: body }); }
      open = null;
      continue;
    }
    open.lines.push(line);
  }
  // Unclosed: show its content inline, as written.
  if (open) plain.push(...open.lines);
  flush();
  return out.length ? out : [{ kind: 'text', text: '' }];
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Render a message with every marked block folded into a stub. `render` is
 *  the caller's markdown renderer; text without markers goes straight to it. */
export function withViewStubs(text: string, render: (md: string) => string): string {
  if (!text.includes('ovr:view')) return render(text);
  return splitViewBlocks(text).map(seg => seg.kind === 'text'
    ? (seg.text.trim() ? render(seg.text) : '')
    : `<details class="viewStub" data-view-stub="${esc(seg.surfaceId)}"><summary><span class="viewStubArrow">→</span><span class="viewStubTitle">${esc(seg.title)}</span><span class="viewStubHint">in the panel</span><button type="button" class="viewStubGo" data-view-go="${esc(seg.surfaceId)}" title="Show this view in the panel">show</button></summary><div class="viewStubBody">${render(seg.text)}</div></details>`,
  ).join('');
}

/** Delegated-click helper: the view id of a clicked stub "show" button, or null. */
export function clickedViewGo(target: EventTarget | null): string | null {
  const node = target as Node | null;
  const el = node?.nodeType === 3 ? node.parentElement : (node as HTMLElement | null);
  return el?.closest?.('[data-view-go]')?.getAttribute('data-view-go') ?? null;
}

export const VIEW_FOCUS_EVENT = 'overlord:view-focus';
