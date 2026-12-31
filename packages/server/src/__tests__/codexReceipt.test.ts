import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { trackCodexReceipt } from '../pty/codexReceipt.js';

const row = (text: string, role = 'user', timestamp = new Date().toISOString()) =>
  JSON.stringify({ timestamp, type: 'response_item', payload: {
    type: 'message', role, content: [{ type: 'input_text', text }],
  } }) + '\n';

describe('Codex transcript receipt', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'codex-receipt-'));
    path = join(dir, 'rollout.jsonl');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('ignores history, replies and similar messages, retaining an exact new receipt', () => {
    writeFileSync(path, row('ok'));
    const received = trackCodexReceipt(() => path, 'ok');
    expect(received()).toBe(false);
    appendFileSync(path, row('ok', 'assistant') + row('okay') + row('ok', 'user', '2001-01-01'));
    expect(received()).toBe(false);
    appendFileSync(path, row('ok'));
    expect(received()).toBe(true);
    expect(received()).toBe(true);
  });

  it('handles delayed discovery without accepting an old matching turn', () => {
    let target: string | undefined;
    const received = trackCodexReceipt(() => target, '[ovr-watch] test');
    expect(received()).toBe(false);
    target = path;
    expect(received()).toBe(false);
    writeFileSync(path, row('[ovr-watch] test', 'user', '2020-01-01'));
    expect(received()).toBe(false);
    appendFileSync(path, row('[ovr-watch] test'));
    expect(received()).toBe(true);
  });

  it('can confirm on first read after a new path is bound', () => {
    const received = trackCodexReceipt(() => path, 'next');
    path = join(dir, 'new.jsonl');
    writeFileSync(path, row('next'));
    expect(received()).toBe(true);
  });

  it('re-reads a split UTF-8 line after a large unrelated record', () => {
    writeFileSync(path, '');
    const received = trackCodexReceipt(() => path, 'test\r\nżółw');
    const bytes = Buffer.from(row('test\nżółw'));
    const split = bytes.indexOf('ż') + 1;
    appendFileSync(path, row('x'.repeat(700000), 'assistant'));
    appendFileSync(path, bytes.subarray(0, split));
    expect(received()).toBe(false);
    appendFileSync(path, bytes.subarray(split));
    expect(received()).toBe(true);
  });
});
