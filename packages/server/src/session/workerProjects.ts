import * as os from 'os';
import * as path from 'path';
import { encodeProjectSlug } from '../brain/brainContext.js';

/** Folders where Overlord runs its own `claude -p` queries (haiku-worker: older versions). */
const WORKER_DIRS = ['query-worker', 'haiku-worker'];

/** Is this `~/.claude/projects` folder Overlord's own, not a project of the user?
 *  Exact names only: a user's project may have "worker" in its name. */
export function isWorkerProjectSlug(slug: string): boolean {
  const wanted = slug.toLowerCase();
  return WORKER_DIRS.some((dir) =>
    encodeProjectSlug(path.join(os.homedir(), '.claude', 'overlord', dir)).toLowerCase() === wanted);
}
