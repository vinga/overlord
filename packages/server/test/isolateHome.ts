import * as fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import os from 'os';
import * as path from 'path';

/**
 * Runs before every test file: no test may reach the real ~/.claude. A full run
 * on Windows once replaced the live-pty.json that sessions are resumed from.
 *
 * - The home is a temp folder from the start, also for tests that set none.
 * - Windows' os.homedir() reads USERPROFILE and ignores HOME, so a test that
 *   fakes only HOME got the real home. Here it follows HOME, as on macOS/Linux.
 */
const root = process.env.OVERLORD_TEST_HOMES;
if (!root) throw new Error('OVERLORD_TEST_HOMES is not set: test/globalSetup.ts did not run');

const home = fs.mkdtempSync(path.join(root, 'home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

// No test looks at the real process list; reading it costs seconds on Windows.
process.env.OVERLORD_PROCESS_SNAPSHOT = '0';

if (process.platform === 'win32') {
  os.homedir = () => process.env.HOME || home;
  syncBuiltinESMExports(); // `import * as os` / `import { homedir }` see it too
}
