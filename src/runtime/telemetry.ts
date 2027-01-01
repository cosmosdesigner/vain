import type { EngineHooks } from "./engine.js";

type TurnStatus = "completed" | "blocked" | "failed" | "cancelled";

/** Pass a bound span method or a callback that calls it. The return value is ignored. */
export type EngineTelemetryAddEvent = (
  name: "vain.runtime.turn.settled",
  attributes: Readonly<Record<string, number | TurnStatus>>,
) => unknown;

const diagnosticFields = [
  ["duration_ms", "durationMs"],
  ["active_ms", "activeMs"],
  ["approval_ms", "approvalMs"],
  ["inference_ms", "inferenceMs"],
  ["tool_ms", "toolMs"],
  ["first_output_ms", "firstOutputMs"],
] as const;
const maxMetric = 2 ** 31 - 1;

function ownValue(object: unknown, key: string): unknown {
  if (typeof object !== "object" || object === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

function addNumber(attributes: Record<string, number | TurnStatus>, name: string, value: unknown): void {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= maxMetric) {
    attributes[name] = value === 0 ? 0 : value;
  }
}

/** Optional best-effort observer for committed engine settlements. No registration or I/O. */
export function createEngineTelemetryObserver(addEvent: EngineTelemetryAddEvent): NonNullable<EngineHooks["onEvent"]> {
  return event => {
    try {
      const type = ownValue(event, "type");
      if (type !== "complete" && type !== "execution-checkpoint") return;
      const data = ownValue(event, "data");
      const settlement = type === "complete" ? data : ownValue(data, "runtimePause");
      const status = ownValue(settlement, "status");
      if (status !== "blocked" && status !== "cancelled" &&
          (type !== "complete" || (status !== "completed" && status !== "failed"))) return;

      const attributes: Record<string, number | TurnStatus> = { status };
      addNumber(attributes, "rounds", ownValue(settlement, "rounds"));
      addNumber(attributes, "calls", ownValue(settlement, "calls"));
      const diagnostics = ownValue(event, "diagnostics");
      for (const [name, key] of diagnosticFields) addNumber(attributes, name, ownValue(diagnostics, key));
      void Promise.resolve(addEvent("vain.runtime.turn.settled", attributes)).catch(() => undefined);
    } catch { /* Malformed input and observer failures must not affect the engine. */ }
  };
}
