import { describe, expect, it } from 'vitest';
import { macLangOnDevice, parseSelftest } from '../speech/macSpeech.js';

describe('parseSelftest', () => {
  it('reads onDevice from the selftest line, past log noise', () => {
    const out = '2026-11-29 overlord-speech No Assistant asset for language pl-PL\n'
      + '{"microphone":"authorized","onDevice":false,"lang":"pl-PL","supported":true,"type":"selftest"}\n';
    expect(parseSelftest(out)).toBe(false);
    expect(parseSelftest('{"type":"selftest","onDevice":true}')).toBe(true);
  });

  it('is unknown without a selftest line', () => {
    expect(parseSelftest('')).toBeNull();
    expect(parseSelftest('{"type":"result","onDevice":true}')).toBeNull();
    expect(parseSelftest('{broken')).toBeNull();
  });
});

describe('macLangOnDevice', () => {
  it('is unknown when the helper is missing', async () => {
    expect(await macLangOnDevice('xx-XX', '/nonexistent/overlord-speech')).toBeNull();
  });
});
