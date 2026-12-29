import { withViewStubs } from '../../lib/viewMarker';
import React from 'react';
import type { Session } from '../../types';
import styles from '../DetailPanel.module.css';
import { setJiraProjectAllowlist, hasJiraAllowlist, urlTicketKey, prUrlRef, collectInlineMatches, splitPathLine } from '../../lib/jiraInline';
import { marked } from 'marked';
import { localImageSrc } from '../../lib/localImage';
import { replaceAskLinks } from '../../lib/askLink';
import { keepWindowsPathBackslashes } from '../../lib/windowsPathEscapes';

marked.setOptions({ breaks: true });

// Open all links in new tab; keep `\.` etc. in Windows paths (see windowsPathEscapes)
marked.use({
  hooks: {
    preprocess: keepWindowsPathBackslashes,
    postprocess(html: string) {
      return html.replace(/<a /g, '<a target="_blank" rel="noopener noreferrer" ');
    },
  },
});

export const MARKDOWN_CACHE_MAX = 500;
export const markdownCache = new Map<string, string>();

/** Feed the inline-ticket matcher from settings. markdownCache is keyed by text
 *  alone, so HTML rendered under the previous allowlist has to go. */
export function setJiraProjects(raw: string | undefined) {
  if (setJiraProjectAllowlist(raw)) markdownCache.clear();
}

/** Pin icon appended to a ticket or PR token (drawn by CSS); the delegated
 *  click handler in DetailPanel turns it into a POST. */
export function makeAddButton(doc: Document, cls: string, label: string): HTMLButtonElement {
  const add = doc.createElement('button');
  add.className = cls;
  add.setAttribute('tabindex', '-1');
  add.setAttribute('title', label);
  add.setAttribute('aria-label', label);
  return add;
}

export const makeJiraAddButton = (doc: Document, key: string) =>
  makeAddButton(doc, 'jiraAddBtn', `Pin ${key} to this session`);

export const makePrAddButton = (doc: Document, ref: string) =>
  makeAddButton(doc, 'prAddBtn', `Pin ${ref} to this session`);

/** Copy-link icon on a ticket or PR token, before its `+`; the delegated click
 *  handler resolves the URL (a ticket's needs the Jira base URL). */
export function makeCopyButton(doc: Document): HTMLButtonElement {
  const btn = doc.createElement('button');
  btn.className = 'inlineCopyBtn';
  btn.setAttribute('tabindex', '-1');
  btn.setAttribute('title', 'Copy link');
  btn.setAttribute('aria-label', 'Copy link');
  return btn;
}

/** Exported for tests: turns rendered markdown HTML into the feed's final HTML —
 *  fence action bars, file-path spans, ticket and PR tokens with their `+`. */
export function linkifyPaths(html: string, wrapFences = true): string {
  if (typeof DOMParser === 'undefined') return html;
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
  const root = doc.body.firstChild as HTMLElement | null;
  if (!root) return html;
  // Wrap every fenced block with a hover action bar: a copy-to-clipboard button
  // for all of them, plus a "render" toggle on ```markdown / ```md fences so
  // their content can be shown as real formatted markdown instead of grey source.
  if (wrapFences) {
    root.querySelectorAll('pre').forEach((el) => {
      const pre = el as HTMLElement;
      const parent = pre.parentElement;
      if (!parent || parent.classList.contains('codeBlock')) return;
      const code = pre.querySelector('code');
      const isMarkdown = !!code && /(^|\s)language-(markdown|md)(\s|$)/.test(code.className);
      const wrapper = doc.createElement('div');
      wrapper.className = isMarkdown ? 'codeBlock mdFence' : 'codeBlock';
      const actions = doc.createElement('div');
      actions.className = 'codeBlockActions';
      if (isMarkdown) {
        wrapper.setAttribute('data-md-src', encodeURIComponent(code!.textContent ?? ''));
        const btn = doc.createElement('button');
        btn.className = 'mdFenceToggle';
        btn.setAttribute('type', 'button');
        btn.setAttribute('data-state', 'source');
        btn.textContent = 'render';
        actions.appendChild(btn);
      }
      const copy = doc.createElement('button');
      copy.className = 'codeCopyBtn';
      copy.setAttribute('type', 'button');
      copy.setAttribute('title', 'Copy to clipboard');
      copy.setAttribute('aria-label', 'Copy code block to clipboard');
      copy.textContent = 'copy';
      actions.appendChild(copy);
      parent.replaceChild(wrapper, pre);
      wrapper.appendChild(actions);
      wrapper.appendChild(pre);
    });
  }
  replaceAskLinks(doc, root);
  // Ticket URLs are already anchors by the time we get here (marked autolinks
  // them), and the walker below skips anchor text — so pin them in place: keep
  // the link, hang a `+` off it. Anchors inside code fences are left alone.
  root.querySelectorAll('a[href]').forEach((a) => {
    if (a.closest('pre, code')) return;
    const href = a.getAttribute('href') ?? '';
    // `[name](file:///abs/path#L19-L49)` (Antigravity's style): the browser
    // blocks file:// from an http page, so make it a file-path span instead,
    // which opens in the file viewer like a bare path does.
    // Codex also emits bare drive paths in Markdown links (C:/... or C:\...).
    const fileUrl = /^(?:file:\/\/(?=\/)|(?=[A-Za-z]:[\\/]))([^#?]+)(?:#L(\d+))?/i.exec(href);
    if (fileUrl) {
      let path = fileUrl[1];
      try { path = decodeURIComponent(path); } catch { /* keep raw */ }
      // file:///C:/x → "/C:/x": no such path on Windows, drop the slash.
      if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1);
      const span = doc.createElement('span');
      span.setAttribute('data-file-path', path);
      if (fileUrl[2]) span.setAttribute('data-file-line', fileUrl[2]);
      span.className = 'inlineFilePath';
      span.setAttribute('title', path);
      while (a.firstChild) span.appendChild(a.firstChild);
      a.replaceWith(span);
      return;
    }
    // PRs first: a PR URL often carries a ticket key in its branch segment, but
    // it is a PR link — the `+` must pin the PR, not the ticket.
    const prRef = prUrlRef(href);
    if (prRef) {
      if (a.querySelector('.prAddBtn')) return;
      a.setAttribute('data-pr-ref', prRef);
      a.className = `${a.className} inlinePrRef`.trim();
      a.appendChild(makeCopyButton(doc));
      a.appendChild(makePrAddButton(doc, prRef));
      return;
    }
    if (!hasJiraAllowlist()) return;
    const key = urlTicketKey(href);
    if (!key || a.querySelector('.jiraAddBtn')) return;
    a.setAttribute('data-jira-key', key);
    a.className = `${a.className} inlineJiraKey`.trim();
    a.appendChild(makeCopyButton(doc));
    a.appendChild(makeJiraAddButton(doc, key));
  });
  // Code contexts are walked too — paths in backticks are the most common
  // presentation — but only `path` matches are wrapped there, in a span that
  // stays visually silent until hover. Jira tokens (and their `+` buttons)
  // never enter code. Span wrapping keeps `textContent` byte-identical, so
  // copy-paste and the mdFence render toggle are unaffected.
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      let p = node.parentElement;
      while (p && p !== root) {
        if (p.tagName === 'A') return NodeFilter.FILTER_REJECT;
        p = p.parentElement;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const textNodes: Text[] = [];
  let n: Node | null;
  while ((n = walker.nextNode())) textNodes.push(n as Text);
  for (const tn of textNodes) {
    const text = tn.nodeValue ?? '';
    const inCode = tn.parentElement?.closest('pre, code') != null;
    let matches = collectInlineMatches(text);
    if (inCode) matches = matches.filter((m) => m.kind === 'path');
    if (matches.length === 0) continue;
    const frag = doc.createDocumentFragment();
    let last = 0;
    for (const match of matches) {
      if (match.index > last) frag.appendChild(doc.createTextNode(text.slice(last, match.index)));
      const span = doc.createElement('span');
      if (match.kind === 'path') {
        const { path, line } = splitPathLine(match.text);
        span.setAttribute('data-file-path', path);
        if (line !== undefined) span.setAttribute('data-file-line', String(line));
        span.className = inCode ? 'inlineFilePathCode' : 'inlineFilePath';
        span.textContent = match.text;
      } else if (match.kind === 'pr') {
        const ref = match.key ?? match.text;
        span.setAttribute('data-pr-ref', ref);
        span.className = 'inlinePrRef';
        span.appendChild(doc.createTextNode(match.text));
        span.appendChild(makeCopyButton(doc));
        span.appendChild(makePrAddButton(doc, ref));
      } else {
        const key = match.key ?? match.text;
        span.setAttribute('data-jira-key', key);
        span.className = 'inlineJiraKey';
        span.appendChild(doc.createTextNode(match.text));
        span.appendChild(makeCopyButton(doc));
        span.appendChild(makeJiraAddButton(doc, key));
      }
      frag.appendChild(span);
      last = match.index + match.text.length;
    }
    if (last < text.length) frag.appendChild(doc.createTextNode(text.slice(last)));
    tn.parentNode?.replaceChild(frag, tn);
  }
  // `![alt](/abs/path.png)` — the browser cannot load a filesystem path, so
  // route it through the guarded file endpoint; a click opens it full size.
  root.querySelectorAll('img').forEach((img) => {
    const src = localImageSrc(img.getAttribute('src') ?? '');
    if (!src) return;
    img.setAttribute('src', src);
    img.setAttribute('loading', 'lazy');
    img.classList.add('feedImage');
    if (img.closest('a')) return;
    const link = doc.createElement('a');
    link.setAttribute('href', src);
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
    img.parentNode?.replaceChild(link, img);
    link.appendChild(img);
  });
  return root.innerHTML;
}
export function renderMarkdown(text: string, wrapFences = true): string {
  const cacheKey = wrapFences ? text : `@nofence@${text}`;
  const cached = markdownCache.get(cacheKey);
  if (cached !== undefined) return cached;
  // Marked view blocks (<!--ovr:view id-->) fold into one-line stubs.
  const result = withViewStubs(text, md => linkifyPaths(marked.parse(md) as string, wrapFences));
  if (markdownCache.size >= MARKDOWN_CACHE_MAX) {
    markdownCache.delete(markdownCache.keys().next().value!);
  }
  markdownCache.set(cacheKey, result);
  return result;
}

export function formatModel(model: string): string {
  return model.replace(/^claude-/, '').replace(/-\d{8}$/, '');
}

export function getContextWindow(model: string | undefined, inputTokens: number | undefined): number {
  // Haiku family is 200k. Opus/Sonnet 4.x support a 1M context beta; if observed
  // tokens exceed 200k we know the session is on 1M, otherwise assume 200k.
  if (model && /haiku/i.test(model)) return 200_000;
  if (inputTokens !== undefined && inputTokens > 200_000) return 1_000_000;
  return 200_000;
}

export function assistantLabel(provider?: Session['provider']): string {
  if (provider === 'codex') return 'codex';
  if (provider === 'opencode') return 'opencode';
  if (provider === 'antigravity') return 'antigravity';
  if (provider === 'aider') return 'aider';
  return 'claude';
}

export function assistantDisplayName(provider?: Session['provider']): string {
  if (provider === 'codex') return 'Codex';
  if (provider === 'opencode') return 'OpenCode';
  if (provider === 'antigravity') return 'Antigravity';
  if (provider === 'aider') return 'Aider';
  return 'Claude';
}

export function assistantPillClass(provider: Session['provider'] | undefined, styles: Record<string, string>): string {
  if (provider === 'codex') return styles.assistantPillCodex;
  if (provider === 'opencode') return styles.assistantPillOpencode;
  if (provider === 'antigravity') return styles.assistantPillAntigravity;
  return styles.assistantPillClaude;
}
