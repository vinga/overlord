// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { askPrompt, clickedAskPrompt, markUsedAskLinks, sentUserTexts } from '../askLink';
import { renderMarkdown as renderFeed } from '../../components/detail/markdown';
import { renderMarkdown as renderPhone } from '../renderMarkdown';

const parse = (html: string) => {
  const div = document.createElement('div');
  div.innerHTML = html;
  return div;
};

describe('askPrompt', () => {
  it('decodes the prompt', () => {
    expect(askPrompt('ask:show%20me%20who%20waits')).toBe('show me who waits');
  });
  it('refuses empty, slash, shell, too long and other schemes', () => {
    expect(askPrompt('ask:%20')).toBeNull();
    expect(askPrompt('ask:%2Fclear')).toBeNull();
    expect(askPrompt('ask:!rm')).toBeNull();
    expect(askPrompt(`ask:${'a'.repeat(2001)}`)).toBeNull();
    expect(askPrompt('https://x.y')).toBeNull();
  });
});

describe.each([['feed', renderFeed], ['phone', renderPhone]])('%s markdown', (_name, render) => {
  it('turns an ask: link into a chip carrying the prompt', () => {
    const root = parse(render('Queue: [Someone waits](ask:show%20me%20who%20waits)'));
    const btn = root.querySelector<HTMLButtonElement>('button.askLink')!;
    expect(btn.textContent).toBe('Someone waits');
    expect(btn.getAttribute('data-ask-prompt')).toBe('show me who waits');
    expect(root.querySelector('a')).toBeNull();
  });

  it('leaves a refused link as plain text and code untouched', () => {
    const root = parse(render('[Clear](ask:%2Fclear) and `[x](ask:hi)`'));
    expect(root.querySelector('.askLink')).toBeNull();
    expect(root.textContent).toContain('Clear');
    expect(root.querySelector('code')!.textContent).toBe('[x](ask:hi)');
  });
});

describe('clickedAskPrompt', () => {
  it('acts only inside an ask scope', () => {
    const root = parse(renderFeed('[Go](ask:go%20on)'));
    const btn = root.querySelector('.askLink')!;
    expect(clickedAskPrompt(btn)).toBeNull();
    root.setAttribute('data-ask-scope', '');
    expect(clickedAskPrompt(btn.firstChild)).toBe('go on');
  });
});

describe('used chips', () => {
  it('collects the trimmed text of user messages only', () => {
    const sent = sentUserTexts(
      [{ kind: 'message', role: 'user', content: ' go on \n' }, { kind: 'message', role: 'assistant', content: 'no' }],
      undefined,
      [{ kind: 'tool', content: 'ls' }],
    );
    expect([...sent]).toEqual(['go on']);
  });

  it('marks a chip whose prompt was sent, and unmarks it when it was not', () => {
    const root = parse(renderFeed('[Go](ask:go%20on) or [Stop](ask:stop)'));
    markUsedAskLinks(root, new Set(['go on']));
    const [go, stop] = root.querySelectorAll<HTMLElement>('.askLink');
    expect(go.classList.contains('askLinkUsed')).toBe(true);
    expect(go.title).toBe('Sent — click to send again: go on');
    expect(stop.classList.contains('askLinkUsed')).toBe(false);
    markUsedAskLinks(root, new Set());
    expect(go.classList.contains('askLinkUsed')).toBe(false);
    expect(go.title).toBe('Send: go on');
  });
});
