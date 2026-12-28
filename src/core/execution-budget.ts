/** A deadline that can be suspended while waiting for a human. */
export function executionClock(limit: number, suspendable: boolean) {
  const controller = new AbortController();
  let remaining = limit;
  let started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    remaining = Math.max(0, remaining - (performance.now() - started));
  };
  const start = () => {
    if (timer !== undefined || controller.signal.aborted) return;
    if (remaining <= 0) { controller.abort(); return; }
    started = performance.now();
    timer = setTimeout(() => {
      stop();
      controller.abort();
    }, Math.ceil(remaining));
  };
  const remainingMs = () => Math.max(0, remaining - (timer === undefined ? 0 : performance.now() - started));
  start();
  return {
    signal: controller.signal,
    get remainingMs() { return remainingMs(); },
    check() {
      if (remainingMs() <= 0) { stop(); controller.abort(); }
    },
    stop,
    async approval<T>(wait: () => Promise<T>): Promise<T> {
      if (!suspendable) return wait();
      stop();
      try { return await wait(); }
      finally { start(); }
    },
  };
}
