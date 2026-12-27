/**
 * Reject when `work` takes longer than `ms`. The work itself is not cancelled
 * (CDP has no way to), so use this only for reads whose late answer is harmless.
 *
 * Why: a page in an endless loop or a worker that never answers leaves its CDP
 * call pending for good. One of those used to hang every verb that lists tabs
 * or extensions.
 */
export async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
    // The loser may still fail later, when its socket closes.
    work.catch(() => undefined);
  }
}
