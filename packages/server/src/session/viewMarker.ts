/**
 * View markers: an agent wraps a block of its message in
 *
 *   <!--ovr:view decisions title="Decisions" attention-->
 *   …markdown…
 *   <!--/ovr:view-->
 *
 * and Overlord shows the block as a pinned view in the right column; the
 * conversation renders it as a one-line stub (client: lib/viewMarker.ts — keep
 * the two regexes in step). Outside Overlord the block is plain markdown.
 */
export interface MarkedView {
  surfaceId: string;
  title?: string;
  attention: boolean;
  markdown: string;
}

const OPEN_RE = /^[ \t]*<!--\s*ovr:view\s+([\w.-]{1,40})((?:\s+[^>]*?)?)\s*-->[ \t]*$/;
const CLOSE_RE = /^[ \t]*<!--\s*\/ovr:view\s*-->[ \t]*$/;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;

export function parseMarkerAttrs(raw: string): { title?: string; attention: boolean } {
  const title = raw.match(/\btitle\s*=\s*"([^"]*)"/)?.[1]?.trim();
  const rest = raw.replace(/\btitle\s*=\s*"[^"]*"/, ' ');
  return { ...(title ? { title } : {}), attention: /(^|\s)attention(\s|$)/.test(rest) };
}

/** Marker blocks in a message, in order. Blocks inside code fences and
 *  unclosed blocks are not views. The same id twice: both are returned (the
 *  caller keeps the last). */
export function parseViewBlocks(text: string): MarkedView[] {
  if (!text.includes('ovr:view')) return [];
  const out: MarkedView[] = [];
  let fence: string | null = null;
  let open: { surfaceId: string; attrs: string; lines: string[] } | null = null;
  for (const line of text.split(/\r?\n/)) {
    const f = line.match(FENCE_RE)?.[1];
    if (!open) {
      if (fence) { if (f && f[0] === fence[0] && f.length >= fence.length) fence = null; continue; }
      if (f) { fence = f; continue; }
      const m = line.match(OPEN_RE);
      if (m) open = { surfaceId: m[1], attrs: m[2] ?? '', lines: [] };
      continue;
    }
    // Inside a block: its own fences are content; a close marker inside one is not a close.
    if (fence) { if (f && f[0] === fence[0] && f.length >= fence.length) fence = null; open.lines.push(line); continue; }
    if (f) { fence = f; open.lines.push(line); continue; }
    if (CLOSE_RE.test(line)) {
      const markdown = open.lines.join('\n').trim();
      if (markdown) out.push({ surfaceId: open.surfaceId, ...parseMarkerAttrs(open.attrs), markdown });
      open = null;
      continue;
    }
    open.lines.push(line);
  }
  return out;
}
