/** A speech feed item was silenced (muted or cut off). Older items have no flag: muted. */
export function speechWasMuted(item: { speechMuted?: boolean }): boolean {
  return item.speechMuted !== false;
}
