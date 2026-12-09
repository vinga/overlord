import { describe, it, expect } from 'vitest';
import { wsUrl } from '../wsUrl';

describe('wsUrl', () => {
  it('uses ws on the local dev origin', () => {
    expect(wsUrl({ protocol: 'http:', host: 'localhost:5173' })).toBe('ws://localhost:5173/ws');
  });

  it('marks a phone connection in the URL', () => {
    expect(wsUrl({ protocol: 'https:', host: 'mac.example.ts.net' }, { lite: true })).toBe('wss://mac.example.ts.net/ws?lite=1');
  });

  it('declares the phone update interval before the first snapshot', () => {
    expect(wsUrl({ protocol: 'https:', host: 'mac.example.ts.net' }, { lite: true, minIntervalMs: 15000 })).toBe('wss://mac.example.ts.net/ws?lite=1&intervalMs=15000');
    expect(wsUrl({ protocol: 'http:', host: 'localhost:5173' }, { minIntervalMs: 15000 })).toBe('ws://localhost:5173/ws');
  });

  it('opts only capable phone clients into incremental updates', () => {
    expect(wsUrl({ protocol: 'http:', host: 'localhost:5173' }, { lite: true, liteDeltas: true })).toBe('ws://localhost:5173/ws?lite=1&delta=1');
    expect(wsUrl({ protocol: 'http:', host: 'localhost:5173' }, { liteDeltas: true })).toBe('ws://localhost:5173/ws');
  });

  it('uses wss behind an https hostname', () => {
    expect(wsUrl({ protocol: 'https:', host: 'mac.example.ts.net' })).toBe('wss://mac.example.ts.net/ws');
  });
});
