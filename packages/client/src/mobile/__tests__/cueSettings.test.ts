// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { readCueSettings, writeCueSettings } from '../cueSettings';

describe('cue settings', () => {
  beforeEach(() => localStorage.clear());

  it('has sound and vibration on by default', () => {
    expect(readCueSettings()).toEqual({ sound: true, vibrate: true });
  });

  it('remembers what was switched off', () => {
    writeCueSettings({ sound: true, vibrate: false });
    expect(readCueSettings()).toEqual({ sound: true, vibrate: false });
    writeCueSettings({ sound: false, vibrate: true });
    expect(readCueSettings()).toEqual({ sound: false, vibrate: true });
  });
});
