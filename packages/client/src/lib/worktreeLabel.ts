/** Folder name of a worktree, without the repo name it usually starts with:
 *  `offer-engine-search-plan` in room `offer-engine` reads `search-plan`. */
export function worktreeLabel(name: string, roomName: string): string {
  const prefix = roomName.toLowerCase();
  const rest = name.toLowerCase().startsWith(prefix) ? name.slice(prefix.length).replace(/^[-_. ]+/, '') : '';
  return rest || name;
}
