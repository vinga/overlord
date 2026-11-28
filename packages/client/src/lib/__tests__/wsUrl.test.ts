import { describe, it, expect } from 'vitest';
import { wsUrl } from '../wsUrl';

describe('wsUrl', () => {
  it('uses ws on the local dev origin', () => {
    expect(wsUrl({ protocol: 'http:', host: 'localhost:5173' })).toBe('ws://localhost:5173/ws');
  });

  it('marks a phone connection in the URL', () => {
    expect(wsUrl({ protocol: 'https:', host: 'mac.example.ts.net' }, { lite: true })).toBe('wss://mac.example.ts.net/ws?lite=1');
  });

  it('uses wss behind an https hostname', () => {
    expect(wsUrl({ protocol: 'https:', host: 'mac.example.ts.net' })).toBe('wss://mac.example.ts.net/ws');
  });
});
