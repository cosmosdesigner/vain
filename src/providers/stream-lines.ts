/** Bound wire buffering independently of the turn's normalized event limits. */
export async function* streamLines(body: AsyncIterable<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  const limit = 512 * 1024;
  let pending = "";
  for await (const chunk of body) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
    pending = lines.pop()!;
    if (pending.length > limit) throw new Error("Provider frame exceeds stream limit");
    for (const line of lines) {
      if (line.length > limit) throw new Error("Provider frame exceeds stream limit");
      yield line;
    }
  }
  pending += decoder.decode();
  if (pending.length > limit) throw new Error("Provider frame exceeds stream limit");
  if (pending) yield pending;
}
