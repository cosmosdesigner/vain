/** Bound speculative work to one contiguous read-only group. Preparation and
 * intent recording are serialized; result publication follows call order. */
export async function scheduleInspections<T>(
  items: readonly T[],
  run: (item: T, ready: () => void, publish: Promise<void>) => Promise<boolean>,
): Promise<boolean> {
  let start = Promise.resolve(), publish = Promise.resolve();
  const jobs = items.map((item) => {
    const previousStart = start, previousPublish = publish;
    const ready = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    start = ready.promise;
    publish = done.promise;
    return previousStart.then(() => run(item, ready.resolve, previousPublish)).finally(async () => {
      ready.resolve();
      await previousPublish;
      done.resolve();
    });
  });
  const results = await Promise.allSettled(jobs);
  for (const result of results) if (result.status === "rejected") throw result.reason;
  return results.some((result) => result.status === "fulfilled" && result.value);
}
