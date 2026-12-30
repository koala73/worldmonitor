/**
 * One queue per key: callers with the same key run one after another, in call
 * order; different keys do not wait for each other. Use it around "read the
 * shared cache, pay on a miss, write the cache" when callers run at once, so
 * the second caller finds the first one's result, as it would have in a loop.
 * A failure reaches its own caller only; the next one in line runs its own fn.
 * Do not call it again with the same key from inside fn: that waits forever.
 *
 * @returns {<R>(key: string, fn: () => Promise<R>) => Promise<R>}
 */
export function createKeyedTurns() {
  const tails = new Map();
  return (key, fn) => {
    const run = (tails.get(key) ?? Promise.resolve()).then(() => fn());
    const tail = run.then(() => {}, () => {}).then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    tails.set(key, tail);
    return run;
  };
}
