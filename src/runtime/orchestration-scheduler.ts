/** Keep actual model invocations serial, even if an engine abandons an aborted request early. */
export function createInferenceLane() {
  let tail = Promise.resolve();
  return function schedule<T>(signal: AbortSignal, invoke: () => T | Promise<T>): Promise<T> {
    const operation = tail.then(() => {
      signal.throwIfAborted();
      return invoke();
    });
    tail = operation.then(() => {}, () => {});
    return operation;
  };
}

/** Always join the drivers. An aborted run may stop waiting for abandoned read-only callbacks. */
export async function runReadWave<T, R>(items: readonly T[], signal: AbortSignal,
  drive: (item: T, track: <V>(invoke: () => V | Promise<V>) => Promise<V>) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const callbacks = new Set<Promise<void>>();
  function track<V>(invoke: () => V | Promise<V>): Promise<V> {
    const operation = Promise.resolve().then(invoke);
    const settled = operation.then(() => {}, () => {});
    callbacks.add(settled);
    void settled.then(() => callbacks.delete(settled));
    return operation;
  }
  const outcomes = await Promise.allSettled(items.map(item => drive(item, track)));
  if (!signal.aborted && callbacks.size) {
    const interrupted = Promise.withResolvers<void>();
    const abort = () => interrupted.resolve();
    signal.addEventListener('abort', abort, { once: true });
    try { await Promise.race([Promise.all(callbacks), interrupted.promise]); }
    finally { signal.removeEventListener('abort', abort); }
  }
  return outcomes;
}

/** Do not jump a serial task in the ready queue (writes and approval-capable work are barriers). */
export function readWavePrefix<T>(ready: readonly T[], max: number, canOverlap: (task: T) => boolean): T[] {
  const wave: T[] = [];
  for (const task of ready) {
    if (wave.length === max || !canOverlap(task)) break;
    wave.push(task);
  }
  return wave;
}
