// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivityItem } from '../../types';
import { FeedSegments } from '../detail/FeedSegments';

let container: HTMLDivElement;
let root: Root;
const styles = new Proxy({}, { get: (_, key) => String(key) }) as Record<string, string>;
const skill: ActivityItem = { kind: 'tool', toolName: 'Skill', content: 'Loading example skill', inputJson: '{"skill":"example"}', resultJson: 'Loaded skill instructions', timestamp: '2026-11-30T12:00:00Z' };
const read: ActivityItem = { kind: 'tool', toolName: 'Read', inputJson: '{"file_path":"/tmp/example"}', content: '/tmp/example', timestamp: '2026-11-30T12:00:01Z' };
const reply: ActivityItem = { kind: 'message', role: 'assistant', content: 'Continuing the task', timestamp: '2026-11-30T12:00:02Z' };
const earlier: ActivityItem = { kind: 'message', role: 'user', content: 'Earlier question', timestamp: '2026-11-30T11:00:00Z' };
const render = (feed: ActivityItem[]) => act(() => root.render(<FeedSegments feed={feed} roleLabel={r => r} sessionState="working" styles={styles} />));
function click(text: string) {
  const button = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === text);
  expect(button, text).toBeTruthy();
  act(() => button!.click());
}
const result = () => container.querySelector('pre.resultView');
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

describe('tool expansion while the conversation updates', () => {
  it('keeps a manually opened result visible when the agent adds text', () => {
    render([skill, read]); click('result');
    expect(result()?.textContent).toBe(skill.resultJson);
    render([skill, read, reply]);
    expect(result()?.textContent).toBe(skill.resultJson);
  });

  it('keeps expansion when a single tool becomes a group and earlier messages are loaded', () => {
    render([skill]); click('result');
    render([skill, read, reply]);
    expect(result()?.textContent).toBe(skill.resultJson);
    render([earlier, { ...skill }, { ...read }, { ...reply }]);
    expect(result()?.textContent).toBe(skill.resultJson);
    click('result');
    expect(result()).toBeNull();
  });

  it('preserves an explicitly expanded group across earlier messages and new replies', () => {
    render([skill, read, reply]);
    act(() => (container.querySelector('.toolGroupHeader') as HTMLButtonElement).click());
    render([earlier, skill, read, reply, { ...reply, content: 'More', timestamp: '2026-11-30T12:00:03Z' }]);
    expect(container.querySelector('.toolNameClickable')).not.toBeNull();
  });

  it('honors an explicit collapse, while untouched groups still auto-fold after a reply', () => {
    render([skill, read]); click('result');
    act(() => (container.querySelector('.toolGroupHeader') as HTMLButtonElement).click());
    render([skill, read, reply]);
    expect(result()).toBeNull();
    act(() => root.unmount()); root = createRoot(container);
    render([skill, read]);
    expect(container.querySelector('.toolNameClickable')).not.toBeNull();
    render([skill, read, reply]);
    expect(container.querySelector('.toolNameClickable')).toBeNull();
  });
});
