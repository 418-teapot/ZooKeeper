import type { ComposedResult } from "../../src/core/compose.js";
import type { Selection, SelectionReport } from "../../src/core/selection.js";

function emptyReport(): SelectionReport {
  return {
    selected: [],
    skipped: [],
    unknown: [],
    invalid: null,
    unmaterialised: [],
    hostFact: null,
  };
}

export function composedResult(
  overrides: Partial<ComposedResult> = {},
): ComposedResult {
  return {
    agents: [],
    skills: [],
    afterExec: [],
    transform: [],
    textComplete: [],
    toolDefinition: [],
    onSettled: [],
    gate: null,
    gateNeedsCaller: false,
    tools: {},
    commands: {},
    report: emptyReport(),
    ...overrides,
  };
}

export function readySelection(
  agents: readonly string[] = [],
  orchestrator?: string,
): Selection {
  return {
    chosen: [],
    agents: [...agents],
    primaries: [...agents],
    tools: [],
    orchestrator,
    status: "ready",
    report: emptyReport(),
  };
}
