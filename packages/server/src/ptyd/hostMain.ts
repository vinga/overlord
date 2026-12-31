import * as fs from 'fs';
import { format } from 'util';

/**
 * Entry of the PTY host on Windows, where the WMI service starts it (see
 * windowsHost.ts): with the user's plain environment and no output streams.
 * Takes over the server's environment from the file named on the command line,
 * sends the console to the log, then runs the host.
 */
const [envFile, logFile] = process.argv.slice(2);

const env = JSON.parse(fs.readFileSync(envFile, 'utf8')) as Record<string, string>;
fs.unlinkSync(envFile); // it may hold keys
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, env);

const log = fs.openSync(logFile, 'a');
const write = (...args: unknown[]): void => {
  try { fs.writeSync(log, format(...args) + '\n'); } catch { /* disk full: go on without a log */ }
};
console.log = console.info = console.warn = console.error = write;

import('./host.js').catch((err) => {
  console.error('[ptyd] failed to start:', err);
  process.exit(1);
});
