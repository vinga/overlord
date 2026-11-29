import { describe, it, expect } from 'vitest';
import { pickSayPids } from '../stopAgentSpeech.js';

describe('pickSayPids', () => {
  it('picks the real say, never the shim or other processes', () => {
    const ps = [
      '  101 bash /Users/x/.local/bin/say Hello there',
      '  102 /usr/bin/say Hello there',
      '  103 say -v Zosia Cześć',
      '  104 node server.js --say',
      '  105 /usr/bin/sayings',
    ].join('\n');
    expect(pickSayPids(ps)).toEqual([102, 103]);
  });
});
