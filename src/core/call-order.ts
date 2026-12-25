/** Logical dispatch order: a recovery retry occupies the failed attempt's slot in its batch. */
export function orderCalls<T>(calls: ReadonlyMap<string, T>, retries: ReadonlyMap<string, string>): T[] {
  const children = new Set(retries.values());
  const ordered: T[] = [];
  const visited = new Set<string>();
  for (const id of calls.keys()) {
    if (children.has(id)) continue;
    let next: string | undefined = id;
    while (next !== undefined && !visited.has(next)) {
      const call = calls.get(next);
      if (call === undefined) throw new Error("Missing recorded recovery call");
      visited.add(next);
      ordered.push(call);
      next = retries.get(next);
    }
  }
  if (visited.size !== calls.size) throw new Error("Invalid recorded recovery call order");
  return ordered;
}
