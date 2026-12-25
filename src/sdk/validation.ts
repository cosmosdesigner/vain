import * as AjvNamespace from "ajv";
import type { ValidateFunction } from "ajv";
import {
  MANIFEST_SCHEMA,
  MESSAGE_SCHEMA,
  POLICY_DECISION_REQUEST_SCHEMA,
  RUN_EVENT_SCHEMA,
  TOOL_SCHEMA,
} from "./schemas.js";

const AjvConstructor = (AjvNamespace as unknown as { default?: typeof AjvNamespace }).default ?? AjvNamespace;
const ajv = new (AjvConstructor as any)({ strict: false });

export const validateManifest = ajv.compile(MANIFEST_SCHEMA);
export const validateTool = ajv.compile(TOOL_SCHEMA);
export const validateMessage = ajv.compile(MESSAGE_SCHEMA);
export const validateRunEvent = ajv.compile(RUN_EVENT_SCHEMA);
export const validatePolicyDecisionRequest = ajv.compile(POLICY_DECISION_REQUEST_SCHEMA);

export function assertValid<T>(validator: ValidateFunction<T>, value: unknown, label: string): asserts value is T {
  if (!validator(value)) {
    throw new Error(`${label} is invalid: ${ajv.errorsText(validator.errors)}`);
  }
}
