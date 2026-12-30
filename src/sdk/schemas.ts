/**
 * Vain · Versioned JSON Schemas for runtime validation
 */

/** Manifest schema with $id, $schema and constraints. */
export const MANIFEST_SCHEMA = {
  $id: "vain-extension-manifest-1.0",
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  required: ["id", "name", "version", "sdkVersion", "capabilities"],
  properties: {
    id: { type: "string", minLength: 1 },
    name: { type: "string", minLength: 1 },
    version: {
      type: "string",
      pattern: "^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?(\\+[0-9A-Za-z.-]+)?$",
    },
    sdkVersion: { type: "integer", minimum: 1 },
    capabilities: {
      type: "array",
      items: {
        oneOf: [
          { type: "object", required: ["type"], properties: { type: { const: "read" } }, additionalProperties: true },
          { type: "object", required: ["type"], properties: { type: { const: "write" } }, additionalProperties: false },
          { type: "object", required: ["type"], properties: { type: { const: "search" } }, additionalProperties: false },
          { type: "object", required: ["type"], properties: { type: { const: "run" }, commandName: { type: "string" } } },
          { type: "object", required: ["type"], properties: { type: { const: "unknown" }, kind: { type: "string" } } },
        ],
      },
    },
    description: { type: "string" },
  },
};

/** Tool definition schema. */
export const TOOL_SCHEMA = {
  $id: "vain-tool-definition-1.0",
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  required: ["name", "description", "inputSchema"],
  properties: {
    name: { type: "string", minLength: 1, pattern: "^[a-zA-Z][a-zA-Z0-9_]*$" },
    description: { type: "string", minLength: 1 },
    inputSchema: {
      type: "object",
      required: ["type"],
      properties: {
        type: { const: "object" },
        properties: { type: "object", additionalProperties: { type: ["object", "boolean"] } },
        required: { type: "array", items: { type: "string" } },
        additionalProperties: { type: ["object", "boolean"] },
      },
    },
    capabilityType: { type: "string", enum: ["read", "write", "search", "run"] },
  },
  additionalProperties: false,
};

/** Message schema. */
export const MESSAGE_SCHEMA = {
  $id: "vain-message-1.0",
  $schema: "http://json-schema.org/draft-07/schema#",
  oneOf: [
    {
      type: "object",
      required: ["role", "content"],
      properties: {
        role: { enum: ["system", "user", "assistant"] as const },
        content: { type: "string" },
      },
      additionalProperties: false,
    },
    {
      type: "object",
      required: ["role", "content"],
      properties: {
        role: { enum: ["tool"] as const },
        content: { type: "string" },
        toolName: { type: "string" },
        toolCallId: { type: "string" },
      },
      additionalProperties: false,
    },
  ],
};

const stringList = { type: "array", items: { type: "string" } };
const expectedCheck = { type: "object", required: ["command", "args", "paths"], properties: {
  command: { type: "string" }, args: stringList, paths: { ...stringList, minItems: 1 },
} };
const workSummary = {
  type: "object", required: ["state", "verification", "files", "checks", "unknownEffects", "untrackedCommands"],
  properties: {
    state: { enum: ["unchanged", "changed_verified", "changed_unverified", "blocked_or_interrupted"] },
    verification: { enum: ["not_applicable", "verified", "unverified"] },
    files: stringList,
    checks: { type: "array", items: { type: "object", required: ["check", "status"], properties: {
      check: expectedCheck, status: { enum: ["not_run", "passed", "failed", "cancelled", "stale", "unknown", "unavailable"] },
      callId: { type: "string" }, code: { type: "string" },
    } } },
    unknownEffects: { type: "boolean" }, untrackedCommands: { type: "boolean" }, nextStep: { type: "string" },
  },
};

/** Run event schema. */
export const RUN_EVENT_SCHEMA = {
  $id: "vain-run-event-1.0",
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  required: ["id", "type", "sessionId"],
  properties: {
    id: { type: "string", minLength: 1 },
    type: { enum: ["start", "delta", "tool-call", "approval", "tool-intent", "tool-output", "tool-result", "model-round", "steering", "execution-checkpoint", "compaction", "recovery", "complete", "error"] as const },
    sessionId: { type: "string", minLength: 1 },
    turnId: { type: "string" },
    callId: { type: "string" },
    diagnostics: {
      type: "object", additionalProperties: false,
      properties: {
        ...Object.fromEntries(["durationMs", "activeMs", "approvalMs", "inferenceMs", "toolMs", "firstOutputMs",
          "repeatedInspections", "stagnantRounds", "failures", "recoveries", "compactions", "roundLimit", "callLimit"]
          .map((key) => [key, { type: "integer", minimum: 0 }])),
        phase: { enum: ["host", "approval", "inference", "tool"] },
        lastOperation: { enum: ["approval", "inference", "tool"] },
         pendingStop: { enum: ["tool_call_budget", "stagnant_inspection"] },
         rejectedContextTokens: { type: "integer", minimum: 1 },
         rootListingRecoveryAttempted: { type: "boolean" },
         usage: { type: "object", additionalProperties: false, required: ["input", "output", "reportedRounds"],
           properties: {
             input: { type: "integer", minimum: 0 }, output: { type: "integer", minimum: 0 },
             reportedRounds: { type: "integer", minimum: 0 },
           },
         },
        context: { type: "object", additionalProperties: false,
          required: ["total", "tools", "instructions", "history", "budget", "reserve", "checkpointResults", "retainedPairs", "duplicateGroups"],
          properties: {
            ...Object.fromEntries(["total", "tools", "instructions", "history", "budget", "reserve", "checkpointResults",
              "retainedPairs", "duplicateGroups"].map((key) => [key, { type: "integer", minimum: 0 }])),
            usage: { type: "object", additionalProperties: false, required: ["input", "output"],
              properties: { input: { type: "integer", minimum: 0 }, output: { type: "integer", minimum: 0 } } },
           },
         },
      },
     },
    data: {
      type: "object",
      anyOf: [
        { required: ["delta"], properties: { delta: { type: "string" } } },
        { required: ["toolName", "argumentsRaw"], properties: { toolName: { type: "string" }, argumentsRaw: { type: "string" } } },
        { required: ["result"], properties: { result: { type: "string" }, checkEvidence: {
          type: "object", required: ["inputs", "stable"], properties: {
            stable: { type: "boolean" }, inputs: { type: "array", items: {
              type: "object", required: ["path", "fingerprint"], properties: {
                path: { type: "string" }, fingerprint: { type: "string" }, editId: { type: "string" },
              },
            } },
          },
        } } },
        { required: ["message"], properties: { message: { type: "string" } } },
        { required: ["request", "decision"], properties: { request: { type: "object" }, decision: { enum: ["allow", "deny", "pending"] } } },
        { required: ["toolName", "target"], properties: { toolName: { type: "string" }, target: { type: "object" } } },
        { required: ["channel", "text"], properties: { channel: { enum: ["stdout", "stderr"] }, text: { type: "string" } } },
        { required: ["instruction", "workspace", "profile", "provider", "model"], properties: { plan: {
          type: "object", required: ["objective", "constraints", "checks"], properties: {
            objective: { type: "string" }, constraints: stringList, checks: { type: "array", items: expectedCheck },
          },
        } } },
        { required: ["round"], properties: { round: { type: "integer", minimum: 1 } } },
        { required: ["through", "summary"], properties: { through: { type: "string" }, summary: { type: "string" } } },
        { required: ["target", "resolution"], properties: { target: { type: "object" }, resolution: { enum: ["outcome_unknown", "skip", "retry"] } } },
        { required: ["status", "reason", "rounds", "calls"], properties: {
          status: { enum: ["completed", "blocked", "failed", "cancelled"] }, reason: { type: "string" },
          rounds: { type: "integer", minimum: 0 }, calls: { type: "integer", minimum: 0 }, work: workSummary,
        } },
        { required: ["work", "pauseReason"], properties: { work: workSummary, pauseReason: { type: "string" } } },
        { required: ["runtimePause"], properties: { runtimePause: {
          type: "object", required: ["status", "reason", "answer", "rounds", "calls"],
          properties: { status: { enum: ["blocked", "cancelled"] }, reason: { type: "string" }, answer: { type: "string" },
            rounds: { type: "integer", minimum: 0 }, calls: { type: "integer", minimum: 0 } },
        } } },
        { required: ["runtimeResumed"], properties: { runtimeResumed: { const: true } } },
        { required: ["runtimeCandidate"], properties: { runtimeCandidate: { type: "string" } } },
        { required: ["runtimeVerification"], properties: { runtimeVerification: {
          type: "object", required: ["ok"], properties: { ok: { type: "boolean" }, reason: { type: "string" } },
        } } },
      ],
    },
  },
};

/** Policy decision request schema. */
export const POLICY_DECISION_REQUEST_SCHEMA = {
  $id: "vain-policy-decision-1.0",
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  required: ["sessionId", "turnId"],
  properties: {
    sessionId: { type: "string", minLength: 1 },
    turnId: { type: "string", minLength: 1 },
    capabilityType: { enum: ["read", "write", "search", "run"] as const },
    pathPattern: { type: "string" },
    commandName: { type: "string" },
    reason: { type: "string" },
  },
};

export type ManifestSchema = typeof MANIFEST_SCHEMA;
export type ToolSchema = typeof TOOL_SCHEMA;
export type MessageSchema = typeof MESSAGE_SCHEMA;
export type RunEventSchema = typeof RUN_EVENT_SCHEMA;
export type PolicyDecisionRequestSchema = typeof POLICY_DECISION_REQUEST_SCHEMA;
