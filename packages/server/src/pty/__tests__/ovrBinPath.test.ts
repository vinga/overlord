import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { OVR_BIN_DIR, withOvrBinOnPath } from '../ovrBinPath.js';

describe('withOvrBinOnPath', () => {
  it('resolves to the repo bin folder holding ovr', () => {
    expect(fs.existsSync(path.join(OVR_BIN_DIR, 'ovr'))).toBe(true);
  });

  it('prepends bin on POSIX and drops a duplicate', () => {
    // A relative folder that exists: a Windows absolute path would carry a ':'.
    const env = withOvrBinOnPath({ PATH: '/usr/bin:src/:/bin' }, 'src', 'linux');
    expect(env.PATH).toBe('src:/usr/bin:/bin');
  });

  it('reuses the Windows Path key, whatever its case', () => {
    const env = withOvrBinOnPath({ Path: 'C:\\Windows;C:\\X' }, OVR_BIN_DIR, 'win32');
    expect(env.Path).toBe(`${OVR_BIN_DIR};C:\\Windows;C:\\X`);
    expect(env.PATH).toBeUndefined();
  });

  it('leaves the env alone when the folder is missing', () => {
    const env = withOvrBinOnPath({ PATH: '/usr/bin' }, path.join(OVR_BIN_DIR, 'nope'), 'linux');
    expect(env.PATH).toBe('/usr/bin');
  });
});
