import type { SessionWorktree } from '../types';
import styles from './WorktreeBadge.module.css';

export function WorktreeIcon() {
  return (
    <svg className={styles.icon} width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.75 11.5v-8A1.25 1.25 0 0 1 3 2.25h2.5L7 4h4.5a1.25 1.25 0 0 1 1.25 1.25v.5" />
      <path d="M4.75 13.75v-5A1.25 1.25 0 0 1 6 7.5h1.75l1.25 1.5h4a1.25 1.25 0 0 1 1.25 1.25v3.5z" />
    </svg>
  );
}

/** Small mark on a session row: this session works in a worktree. Icon only
 *  without a `label` (narrow sidebar rows); the name is in the tooltip. */
export function WorktreeTag({ label, title }: { label?: string; title: string }) {
  return <span className={styles.tag} title={title} aria-label={title}><WorktreeIcon />{label && <span className={styles.name}>{label}</span>}</span>;
}

/** The worktree a session works in: folder and its branch. Others it created are in the tooltip. */
export function WorktreeBadge({ worktrees }: { worktrees: SessionWorktree[] }) {
  const [current, ...others] = worktrees;
  if (!current) return null;
  const line = (w: SessionWorktree) => w.path + (w.branch ? ` (${w.branch})` : '');
  const title = [`Worktree this session works in\n${line(current)}`, ...(others.length > 0 ? [`Also:\n${others.map(line).join('\n')}`] : [])].join('\n\n');
  return (
    <span className={styles.badge} title={title} aria-label={`Worktree ${current.name}${current.branch ? `, branch ${current.branch}` : ''}`}>
      <WorktreeIcon />
      <span className={styles.name}>{current.name}</span>
      {current.branch && <span className={styles.branch}>{current.branch}</span>}
      {others.length > 0 && <span className={styles.more}>+{others.length}</span>}
    </span>
  );
}
