/**
 * Clickable prompt links: an agent writes `[label](ask:<url-encoded prompt>)`
 * and the feed shows a chip that sends the prompt to the session in one click.
 * The chip only acts inside an element marked `data-ask-scope` (an assistant
 * message); elsewhere it renders as plain text.
 */

export const ASK_PROMPT_MAX = 2000;

/** The prompt an `ask:` href carries, or null when it is not one or not allowed:
 *  empty, too long, or a slash command / shell escape. */
export function askPrompt(href: string): string | null {
  if (!/^ask:/i.test(href)) return null;
  let text = href.slice(4);
  try { text = decodeURIComponent(text); } catch { /* keep raw */ }
  text = text.trim();
  if (!text || text.length > ASK_PROMPT_MAX) return null;
  if (text.startsWith('/') || text.startsWith('!')) return null;
  return text;
}

/** Replace every `a[href^="ask:"]` outside code with a chip button; an invalid
 *  one keeps its label as plain text. Mutates `root`. */
export function replaceAskLinks(doc: Document, root: HTMLElement): void {
  root.querySelectorAll('a[href]').forEach((a) => {
    const href = a.getAttribute('href') ?? '';
    if (!/^ask:/i.test(href)) return;
    const prompt = a.closest('pre, code') ? null : askPrompt(href);
    if (prompt === null) {
      a.replaceWith(doc.createTextNode(a.textContent ?? ''));
      return;
    }
    const btn = doc.createElement('button');
    btn.setAttribute('type', 'button');
    btn.className = 'askLink';
    btn.setAttribute('data-ask-prompt', prompt);
    btn.setAttribute('title', `Send: ${prompt}`);
    while (a.firstChild) btn.appendChild(a.firstChild);
    a.replaceWith(btn);
  });
}

/** The trimmed text of every user message in a feed: the prompts already sent. */
export function sentUserTexts(
  ...feeds: ReadonlyArray<ReadonlyArray<{ kind?: string; role?: string; content?: string }> | undefined>
): Set<string> {
  const set = new Set<string>();
  for (const feed of feeds) {
    for (const item of feed ?? []) {
      if (item.kind === 'message' && item.role === 'user' && item.content) set.add(item.content.trim());
    }
  }
  return set;
}

/** Mark chips whose prompt is already in the conversation (`askLinkUsed`), the
 *  way a browser shows a visited link. Applied after render, not baked into the
 *  HTML: renderMarkdown caches by text alone, shared across sessions. A used
 *  chip still sends on click. */
export function markUsedAskLinks(root: ParentNode, sent: ReadonlySet<string>): void {
  root.querySelectorAll<HTMLElement>('.askLink[data-ask-prompt]').forEach((btn) => {
    const prompt = btn.getAttribute('data-ask-prompt') ?? '';
    const used = sent.has(prompt.trim());
    btn.classList.toggle('askLinkUsed', used);
    btn.setAttribute('title', used ? `Sent — click to send again: ${prompt}` : `Send: ${prompt}`);
  });
}

/** Delegated-click helper: the prompt of a clicked, in-scope chip, or null. */
export function clickedAskPrompt(target: EventTarget | null): string | null {
  const node = target as Node | null;
  const el = node?.nodeType === 3 ? node.parentElement : (node as HTMLElement | null);
  const btn = el?.closest?.('.askLink') as HTMLElement | null;
  if (!btn || !btn.closest('[data-ask-scope]')) return null;
  return btn.getAttribute('data-ask-prompt');
}
