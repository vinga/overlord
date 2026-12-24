import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Save the notes as they were before an agent's write
 *  (`~/.claude/overlord/note-backups/<key>/<time>.md`). Never pruned. Throws on failure. */
export function backupNotes(key: string, notes: string): string {
  const dir = path.join(os.homedir(), '.claude', 'overlord', 'note-backups', key.replace(/[^a-zA-Z0-9._-]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (let n = 0; ; n++) {
    const file = path.join(dir, `${stamp}${n ? `-${n}` : ''}.md`);
    try {
      fs.writeFileSync(file, notes, { encoding: 'utf-8', flag: 'wx' });
      return file;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}
