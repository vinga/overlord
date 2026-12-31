import { useCallback, useRef, useState } from 'react';
import type { SessionWorktree } from '../types';
import { RoomFilesPanel } from './RoomFilesPanel';
import { WorktreeIcon } from './WorktreeBadge';
import styles from './SessionFiles.module.css';

interface Props {
  roomCwd: string;
  roomBranch?: string;
  hasPr: boolean;
  worktrees?: SessionWorktree[];
}

/**
 * The session's Files tab. When the session created a worktree, a bar says which
 * folder the tree shows and switches between them; it opens on the worktree.
 */
export function SessionFiles({ roomCwd, roomBranch, hasPr, worktrees }: Props) {
  // Fixed at mount: a worktree created while a file is open must not swap the
  // tree (and an unsaved edit) from under the user. Mount this with a session key.
  const [chosen, setChosen] = useState(() => worktrees?.[0]?.path ?? roomCwd);
  const dirtyRef = useRef(false);
  const onDirtyChange = useCallback((dirty: boolean) => { dirtyRef.current = dirty; }, []);

  const current = worktrees?.find(w => w.path === chosen);
  const cwd = current?.path ?? roomCwd;
  const pick = (path: string) => {
    if (path === cwd) return;
    if (dirtyRef.current && !window.confirm('Discard unsaved changes?')) return;
    dirtyRef.current = false;
    setChosen(path);
  };

  return (
    <>
      {!!worktrees?.length && (
        <div className={styles.bar} data-worktree={!!current}>
          <span className={styles.where} title={cwd}>
            {current && <WorktreeIcon />}
            <span className={styles.kind}>{current ? 'Worktree' : 'Main folder'}</span>
            {current && <span className={styles.name}>{current.name}</span>}
            {(current ? current.branch : roomBranch) && <span className={styles.branch}>{current ? current.branch : roomBranch}</span>}
          </span>
          <span className={styles.switch} role="group" aria-label="Folder shown">
            {worktrees.map(w => (
              <button key={w.path} type="button" aria-pressed={w.path === cwd} title={w.path} onClick={() => pick(w.path)}>
                {worktrees.length > 1 ? w.name : 'Worktree'}
              </button>
            ))}
            <button type="button" aria-pressed={!current} title={roomCwd} onClick={() => pick(roomCwd)}>Main folder</button>
          </span>
        </div>
      )}
      <RoomFilesPanel key={cwd} cwd={cwd} hasPr={!current && hasPr} onDirtyChange={onDirtyChange} />
    </>
  );
}
