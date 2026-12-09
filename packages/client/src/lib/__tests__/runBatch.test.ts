import { describe, it, expect } from 'vitest';
import { runBatch } from '../runBatch';

const res = (status: number) => ({ ok: status >= 200 && status < 300, status }) as Response;

describe('runBatch', () => {
  it('sends one request per id and reports no failures', async () => {
    const seen: string[] = [];
    const failed = await runBatch(['a', 'b', 'c'], async id => { seen.push(id); return res(200); }, 2);
    expect(failed).toBe(0);
    expect(seen.sort()).toEqual(['a', 'b', 'c']);
  });

  it('counts errors and thrown requests, but not 404', async () => {
    const failed = await runBatch(['ok', 'gone', 'bad', 'boom'], async id => {
      if (id === 'boom') throw new Error('network');
      return res(id === 'gone' ? 404 : id === 'bad' ? 500 : 200);
    }, 3);
    expect(failed).toBe(2);
  });

  it('never runs more than the concurrency limit at once', async () => {
    let running = 0;
    let peak = 0;
    await runBatch(['1', '2', '3', '4', '5', '6'], async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise(r => setTimeout(r, 5));
      running--;
      return res(200);
    }, 2);
    expect(peak).toBe(2);
  });

  it('does nothing for an empty list', async () => {
    let calls = 0;
    expect(await runBatch([], async () => { calls++; return res(200); }, 4)).toBe(0);
    expect(calls).toBe(0);
  });
});
