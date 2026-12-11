import { capabilityBindings } from "../../src/core/bindings.js";
import { type Assembly, assemble } from "../../src/core/compose.js";
import type { AgentModeMap, ModeProfile } from "../../src/core/config-types.js";
import type { Capabilities } from "../../src/core/ports/index.js";
import type { SelectionFacts } from "../../src/core/selection.js";
import type { UnitDescriptor } from "../../src/core/unit.js";

export function facts(overrides: Partial<SelectionFacts> = {}): SelectionFacts {
  return {
    agents: [],
    primaries: [],
    tools: [],
    orchestrator: undefined,
    ...overrides,
  };
}

export function assembleForTest(
  profile: ModeProfile | null,
  units: readonly UnitDescriptor[],
  values: Partial<Capabilities>,
  agentModes: AgentModeMap = {},
  orchestrator?: string,
): Assembly {
  return assemble({
    profile,
    units,
    bindings: capabilityBindings({ values }),
    agentModes,
    orchestrator,
  });
}

export function composeForTest(
  profile: ModeProfile | null,
  units: readonly UnitDescriptor[],
  values: Partial<Capabilities>,
  agentModes: AgentModeMap = {},
  orchestrator?: string,
) {
  return assembleForTest(profile, units, values, agentModes, orchestrator)
    .composed;
}
