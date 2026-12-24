import { homedir, tmpdir } from 'os';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Guards test/isolateHome.ts: without it a test run writes to the real ~/.claude.
describe('test home isolation', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('starts every test file in a temp home', () => {
    const root = process.env.OVERLORD_TEST_HOMES!;
    expect(path.dirname(root)).toBe(path.resolve(tmpdir()));
    for (const home of [os.homedir(), homedir(), process.env.HOME!, process.env.USERPROFILE!]) {
      expect(path.dirname(home)).toBe(root);
    }
  });

  it('os.homedir() follows a faked HOME on every platform', () => {
    const fake = path.join(process.env.OVERLORD_TEST_HOMES!, 'fake');
    vi.stubEnv('HOME', fake);
    expect(os.homedir()).toBe(fake);
    expect(homedir()).toBe(fake);
  });
});
