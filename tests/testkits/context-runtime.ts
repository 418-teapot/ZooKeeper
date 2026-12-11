import type { WorkPermit } from "../../src/core/lifecycle/index.js";
import type { ToolCallContext } from "../../src/core/unit.js";

export function permitFor(sessionID: string, signal?: AbortSignal): WorkPermit {
  const effective = signal ?? new AbortController().signal;
  return {
    sessionID,
    signal: effective,
    isActive: () => !effective.aborted,
  };
}

export function callFor(
  sessionID: string,
  overrides: Partial<ToolCallContext> = {},
): ToolCallContext {
  return {
    sessionID,
    signal: new AbortController().signal,
    ...overrides,
  };
}
