import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** One temp root per run; each test file gets its own home in it (isolateHome.ts). */
export default function setup(): () => void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-test-homes-'));
  // Workers inherit the environment of this process.
  process.env.OVERLORD_TEST_HOMES = root;
  return () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
