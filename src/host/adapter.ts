/**
 * Vain · Adapter layer converting internal provider types to SDK formats
 */

import type { InternalRequest, StreamEvent } from "../providers/internal-types.js";
import type { Message, ToolDefinition as SdkToolDef, RunEvent, ExtensionCapability } from "../sdk/index.js";

// =============================================================================
// PROVIDER -> SDK MESSAGE ADAPTER
// =============================================================================

/** Convert an InternalRequest to SDK Messages array. */
export function adaptRequestToMessages(request: InternalRequest): Message[] {
  const messages = request.messages.map((m): Message => {
    if (m.role === "system") {
      return { role: "system" as const, content: m.content } satisfies Message;
    }
    return { 
      role: m.role as "user" | "assistant" | "tool", 
      content: m.content, 
      toolName: (m.toolName ?? undefined) as string | undefined,
      toolCallId: (m.toolCallId ?? undefined) as string | undefined 
    };
  });

  if (request.tools) {
    for (const tool of request.tools) {
      messages.push({ role: "system" as const, content: JSON.stringify(tool) });
    }
  }

  return messages;
}

// =============================================================================
// INTERNAL EVENT -> SDK RUNEVENT ADAPTER
// =============================================================================

/** Convert an internal StreamEvent to a public RunEvent. */
export function adaptEventToRunEvent(event: StreamEvent, sessionId: string, turnId?: string): RunEvent {
  switch (event.type) {
    case "delta":
      return { 
        id: crypto.randomUUID(), 
        type: "delta", 
        sessionId, 
        turnId,
        data: { delta: event.content } 
      };
    
    case "tool-call":
      return { 
        id: crypto.randomUUID(), 
        type: "tool-call", 
        sessionId, 
        turnId,
        callId: event.callId ?? crypto.randomUUID(),
        data: { toolName: event.name, argumentsRaw: event.argumentsRaw } 
      };
    
    case "tool-result":
      return { id: crypto.randomUUID(), type: "tool-result", sessionId, turnId, data: { result: event.result } };
    
    case "complete":
      return { id: crypto.randomUUID(), type: "complete", sessionId, turnId };
    
    case "error":
      return { 
        id: crypto.randomUUID(), 
        type: "error", 
        sessionId, 
        turnId,
        data: { message: event.message, code: event.code } 
      };
  }
}

// =============================================================================
// TOOL DEFINITION ADAPTER (from internal JSON)
// =============================================================================

import type { InternalToolDef } from "./types.js";

/** Convert an internal tool definition to SDK format. */
export function adaptInternalToolToSdk(tool: InternalToolDef): SdkToolDef {
  const capabilityType = getCapabilityTypeFromInternal(tool.capabilityType);
  
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    capabilityType,
  };
}

function getCapabilityTypeFromInternal(capability?: "read" | "write" | "search" | "run"): ExtensionCapability["type"] {
  if (!capability) return "unknown";
  const map: Record<string, ExtensionCapability["type"]> = {
    read: "read",
    write: "write",
    search: "search",
    run: "run",
  };
  return map[capability] ?? "unknown";
}
