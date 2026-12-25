import type { InternalRequest, StreamEvent, StreamProvider } from "./internal-types.js";

/**
 * Deterministic provider used by host and contract tests.
 * Each call consumes one scripted event sequence.
 */
export class ScriptedProvider implements StreamProvider {
  readonly id = "scripted";
  readonly requests: InternalRequest[] = [];
  private readonly scripts: StreamEvent[][];

  constructor(scripts: ReadonlyArray<ReadonlyArray<StreamEvent>>) {
    this.scripts = scripts.map((events) => [...events]);
  }

  async *stream(request: InternalRequest, signal?: AbortSignal): AsyncIterable<StreamEvent> {
    this.requests.push(request);
    const events = this.scripts.shift() ?? [];
    for (const event of events) {
      if (signal?.aborted) return;
      yield event;
    }
  }
}
