import { capabilityBindings } from "./bindings.js";
import { type Assembly, assemble } from "./compose.js";
import type { ConfigSnapshot, ProcessScope } from "./config-snapshot.js";
import {
  defineExtensionService,
  type ExtensionServiceDefinition,
} from "./lifecycle/index.js";
import type { Capabilities } from "./ports/index.js";
import type { HostMaterialisation, Selection } from "./selection.js";
import type { UnitDescriptor } from "./unit.js";

/**
 * Capability values and materialisation the host supplies for a composition.
 * `adopt` receives the finished selection.
 */
export interface HostCapabilities {
  readonly values: Partial<Capabilities>;
  readonly materialisation?: HostMaterialisation;
  adopt?(selection: Selection): void;
}

/** Config scope and unit catalog a composition reads when it is built. */
export interface CompositionInput {
  readonly scope: ProcessScope<ConfigSnapshot>;
  readonly units: readonly UnitDescriptor[];
  readonly orchestrator?: string;
}

/**
 * Builds the assembly from the current snapshot, then lets the host adopt
 * the selection.
 */
export function composeAssembly(
  scope: ProcessScope<ConfigSnapshot>,
  capabilities: HostCapabilities,
  input: CompositionInput,
): Assembly {
  const { modeProfile, agentModes } = scope.snapshot;
  const assembly = assemble({
    profile: modeProfile,
    units: input.units,
    bindings: capabilityBindings({ values: capabilities.values }),
    agentModes,
    ...(input.orchestrator === undefined
      ? {}
      : { orchestrator: input.orchestrator }),
    ...(capabilities.materialisation === undefined
      ? {}
      : { materialisation: capabilities.materialisation }),
  });
  capabilities.adopt?.(assembly.selection);
  return assembly;
}

/** Declares the composition service, built once the capability one exists. */
export function defineCompositionService(
  input: CompositionInput & {
    capabilities: ExtensionServiceDefinition<string, any, HostCapabilities>;
  },
): ExtensionServiceDefinition<
  "composition",
  [typeof input.capabilities],
  Assembly
> {
  const { capabilities } = input;
  return defineExtensionService({
    name: "composition",
    deps: [capabilities],
    create: ({ deps }) =>
      composeAssembly(input.scope, deps[capabilities.name], input),
  });
}
