// The relay reserves two bulk slots. Each active file keeps at most one part awaiting
// acknowledgement. Never open a file, read bytes or hold the background link in the queue.
const LIMIT = 2;
type Queue = { active: number; waiting: Set<() => void> };
const queues = new WeakMap<object, Queue>();

/** FIFO across pickers and chats on one computer. A paused host can't block another in Unified. */
export async function withUploadSlot<T>(link: object, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  let queue = queues.get(link);
  if (!queue) {
    queue = { active: 0, waiting: new Set() };
    queues.set(link, queue);
  }
  if (queue.active < LIMIT) {
    queue.active++;
  } else {
    const { waiting } = queue;
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        waiting.delete(start);
        reject(signal?.reason);
      };
      const start = () => {
        signal?.removeEventListener("abort", cancel);
        waiting.delete(start);
        resolve();
      };
      waiting.add(start);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }
  try {
    signal?.throwIfAborted();
    return await run();
  } finally {
    // Hand off the occupied slot before admitting a new arrival.
    const next = queue.waiting.values().next().value;
    if (next) next();
    else if (--queue.active === 0) queues.delete(link);
  }
}

/** Share and Shortcuts send one message or none. Stop the sibling on failure and keep
 * results in selection order. The composer instead owns each cancellation separately. */
export async function uploadBatch<T, R>(items: readonly T[], signal: AbortSignal,
  send: (item: T, signal: AbortSignal, index: number) => Promise<R>): Promise<R[]> {
  const batch = new AbortController();
  const cancel = () => batch.abort();
  signal.throwIfAborted();
  signal.addEventListener("abort", cancel, { once: true });
  const results: R[] = [];
  let next = 0;
  let failure: unknown;
  async function worker() {
    while (!batch.signal.aborted && next < items.length) {
      const i = next++;
      try {
        results[i] = await send(items[i], batch.signal, i);
      } catch (error) {
        if (!batch.signal.aborted) {
          failure = error;
          cancel();
        }
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(items.length, LIMIT) }, worker));
    signal.throwIfAborted();
    if (batch.signal.aborted) throw failure;
    return results;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
