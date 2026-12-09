/**
 * Send one request per id, at most `concurrency` at a time. Returns how many
 * failed. A 404 counts as done — the item is already gone.
 */
export async function runBatch(
  ids: string[],
  request: (id: string) => Promise<Response>,
  concurrency: number,
): Promise<number> {
  let failed = 0;
  const queue = [...ids];
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      try {
        const res = await request(id);
        if (!res.ok && res.status !== 404) failed++;
      } catch {
        failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, ids.length)) }, worker));
  return failed;
}
