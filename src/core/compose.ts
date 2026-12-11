import { log } from "../utils/logger.js";
import type { ConfigSnapshot, ProcessScope } from "./config-snapshot.js";
import type { AgentModeMap, ModeProfile } from "./config-types.js";
import type { DelegationGate, DelegationJudgeContribution } from "./gate.js";
import { composeGate } from "./gate.js";
import {
  defineExtensionService,
  type ExtensionServiceDefinition,
} from "./lifecycle/index.js";
import type { SettledContribution } from "./loop/settle.js";
import type { Capabilities } from "./ports/index.js";
import type { Selection, SelectionReport } from "./selection.js";
import { type HostMaterialisation, planSelection } from "./selection.js";
import type {
  AfterExecContribution,
  AgentContribution,
  CapabilityKey,
  CommandContribution,
  SkillContribution,
  TextCompleteContribution,
  ToolContribution,
  ToolDefinitionContribution,
  TransformContribution,
  UnitContributions,
  UnitDescriptor,
} from "./unit.js";

/** Capability values the host supplies; unset entries stay unbound. */
export interface CapabilityBindingsInput {
  values?: Partial<Capabilities>;
}

/** Values offered to units; `bind` returns only the keys the host set. */
export interface CapabilityBindings {
  readonly keys: ReadonlySet<CapabilityKey>;
  bind(): Partial<Capabilities>;
}

/**
 * Records which capability keys are set so selection can skip other units.
 */
export function capabilityBindings(
  input: CapabilityBindingsInput,
): CapabilityBindings {
  const values = input.values ?? {};

  const boundValues = Object.entries(values).filter(
    ([, value]) => value !== undefined,
  ) as [CapabilityKey, unknown][];

  const keys = new Set<CapabilityKey>(boundValues.map(([key]) => key));

  return {
    keys,
    bind(): Partial<Capabilities> {
      const bound: Record<string, unknown> = {};
      for (const [key, value] of boundValues) {
        bound[key] = value;
      }
      return bound as unknown as Partial<Capabilities>;
    },
  };
}

/** Selection outcome: chosen, skipped, and unknown units. */
export type CompositionReport = SelectionReport;

/** Contributions of the chosen units, merged for the host to wire up. */
export interface ComposedResult {
  agents: AgentContribution[];
  skills: SkillContribution[];
  afterExec: AfterExecContribution[];
  transform: TransformContribution[];
  textComplete: TextCompleteContribution[];
  toolDefinition: ToolDefinitionContribution[];
  onSettled: SettledContribution[];
  gate: DelegationGate | null;
  gateNeedsCaller: boolean;
  tools: Record<string, ToolContribution>;
  commands: Record<string, CommandContribution>;
  report: CompositionReport;
}

function emptyResult(): ComposedResult {
  return {
    agents: [],
    skills: [],
    afterExec: [],
    transform: [],
    textComplete: [],
    toolDefinition: [],
    onSettled: [],
    tools: {},
    commands: {},
    gate: null,
    gateNeedsCaller: false,
    report: {
      selected: [],
      skipped: [],
      unknown: [],
      invalid: null,
      unmaterialised: [],
      hostFact: null,
    },
  };
}

function emptyComposition(report: SelectionReport): ComposedResult {
  return { ...emptyResult(), report };
}

function collect(
  result: ComposedResult,
  contributions: UnitContributions,
  judges: DelegationJudgeContribution[],
): void {
  switch (contributions.kind) {
    case "agent":
      result.agents.push(...contributions.agents);
      break;
    case "skill":
      result.skills.push(...contributions.skills);
      break;
    case "hook":
      result.afterExec.push(...contributions.afterExec);
      result.transform.push(...contributions.transform);
      result.textComplete.push(...contributions.textComplete);
      result.toolDefinition.push(...contributions.toolDefinition);
      result.onSettled.push(...contributions.onSettled);
      judges.push(...contributions.delegation);
      break;
    case "tool":
      for (const tool of contributions.tools) {
        result.tools[tool.name] = tool;
      }
      break;
    case "command":
      for (const command of contributions.commands) {
        result.commands[command.name] = command;
      }
      break;
  }
}

function unitCapabilities(
  unit: UnitDescriptor,
  capabilities: Partial<Capabilities>,
): Partial<Capabilities> {
  const caps: Partial<Capabilities> = {};
  const source = capabilities as unknown as Record<string, unknown>;
  const target = caps as Record<string, unknown>;
  for (const key of [...unit.needs, ...unit.wants]) {
    target[key] = source[key];
  }
  return caps;
}

/**
 * Runs every chosen unit with the capabilities it needs or wants.
 * A selection that is not ready yields an empty composition.
 */
export function buildComposition(
  selection: Selection,
  capabilities: Partial<Capabilities>,
): ComposedResult {
  if (selection.status !== "ready") {
    return emptyComposition(selection.report);
  }

  const result = emptyResult();
  const judges: DelegationJudgeContribution[] = [];

  for (const unit of selection.chosen) {
    const contributions = unit.create(
      unitCapabilities(unit, capabilities),
      selection,
    );
    collect(result, contributions, judges);
  }

  result.gate = composeGate(judges);
  result.gateNeedsCaller = judges.some((judge) => judge.needsCaller === true);
  result.report = selection.report;
  return result;
}

/** Inputs that decide which units the composition includes. */
export interface AssembleInput {
  profile: ModeProfile | null;
  units: readonly UnitDescriptor[];
  bindings: CapabilityBindings;
  agentModes: AgentModeMap;
  orchestrator?: string;
  materialisation?: HostMaterialisation;
}

/** Selection outcome together with the contributions built from it. */
export interface Assembly {
  readonly selection: Selection;
  readonly composed: ComposedResult;
}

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

function logSelection(selection: Selection): void {
  const invalid = selection.report.invalid;
  if (selection.status === "invalid") {
    log.error({
      hook: "compose",
      event: "selection_invalid",
      orchestrator: invalid?.orchestrator,
      cause: invalid?.cause,
      primaries: invalid?.primaries,
      unmaterialised: selection.report.unmaterialised,
      hostFact: selection.report.hostFact,
    });
  }
  for (const skip of selection.report.skipped) {
    log.info({
      hook: "compose",
      event: "unit_skipped",
      name: skip.name,
      missing: skip.missing,
    });
  }
  for (const entry of selection.report.unknown) {
    log.warn({
      hook: "compose",
      event: "unknown_unit",
      category: entry.category,
      name: entry.name,
    });
  }
}

/** Plans the selection, logs its outcome, then builds the composition. */
export function assemble(input: AssembleInput): Assembly {
  const selection = planSelection({
    profile: input.profile,
    units: input.units,
    available: input.bindings.keys,
    agentModes: input.agentModes,
    orchestrator: input.orchestrator,
    materialisation: input.materialisation,
  });
  logSelection(selection);
  const composed =
    selection.status === "ready"
      ? buildComposition(selection, input.bindings.bind())
      : emptyComposition(selection.report);
  return { selection, composed };
}

/** Session identifiers attached to the log when a handler throws. */
export interface IsolationLogContext {
  sessionID: string;
  callId?: string;
}

function logHandlerCrash(
  name: string,
  logCtx: IsolationLogContext,
  err: unknown,
): void {
  log.error({
    hook: "plugin",
    event: "handler_crashed",
    sessionId: logCtx.sessionID,
    callId: logCtx.callId,
    handler: name,
    error: String(err),
  });
}

/**
 * Awaits each contribution in turn; a throw is logged and the remaining
 * contributions still run.
 */
export async function runIsolated<T extends { name: string }>(
  contributions: readonly T[],
  invoke: (contribution: T) => void | Promise<void>,
  logCtx: IsolationLogContext,
): Promise<void> {
  for (const contribution of contributions) {
    try {
      await invoke(contribution);
    } catch (err) {
      logHandlerCrash(contribution.name, logCtx, err);
    }
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof (value as { then?: unknown } | null | undefined)?.then === "function"
  );
}

/** Does not await handlers: async effects land after this call returns. */
export function runIsolatedSync<T extends { name: string }>(
  contributions: readonly T[],
  invoke: (contribution: T) => unknown,
  logCtx: IsolationLogContext,
): void {
  for (const contribution of contributions) {
    try {
      const result = invoke(contribution);
      if (isThenable(result)) {
        result.then(undefined, (err: unknown) => {
          logHandlerCrash(contribution.name, logCtx, err);
        });
      }
    } catch (err) {
      logHandlerCrash(contribution.name, logCtx, err);
    }
  }
}
