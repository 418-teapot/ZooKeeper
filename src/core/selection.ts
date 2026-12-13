import type { AgentModeMap, ModeProfile } from "./config-types.js";
import type { CapabilityKey, UnitDescriptor, UnitKind } from "./unit.js";

/** Profile sections that hold unit names; each unit kind maps to one. */
export const SELECTION_CATEGORIES = [
  "agents",
  "skills",
  "hooks",
  "tools",
  "commands",
] as const;

/** Profile section a unit belongs to. */
export type SelectionCategory = (typeof SELECTION_CATEGORIES)[number];

const PROFILE_CATEGORY: Record<UnitKind, SelectionCategory> = {
  agent: "agents",
  skill: "skills",
  hook: "hooks",
  tool: "tools",
  command: "commands",
};

/** Enabled name that matches no declared unit; it selects nothing. */
export interface UnknownName {
  readonly category: SelectionCategory;
  readonly name: string;
}

/** Declared unit left out because required capabilities are absent. */
export interface SkippedUnit {
  readonly name: string;
  readonly missing: readonly string[];
}

/** Per-unit outcome, kept for diagnostics even when selection succeeds. */
export interface SelectionReport {
  readonly selected: readonly string[];
  readonly skipped: readonly SkippedUnit[];
  readonly unknown: readonly UnknownName[];
  readonly invalid: InvalidOrchestrator | null;
  readonly unmaterialised: readonly string[];
  readonly hostFact: HostFactUnavailable | null;
}

/** Agent names the host reports as materialised and as default agent. */
export interface AgentMaterialisation {
  readonly agents: readonly string[];
  readonly defaultAgents: readonly string[];
}

/** Why the host cannot answer: no API, a failed request, or no data. */
export type HostFactCause = "no-api" | "request-failed" | "no-data";

/** Host fact recorded as unanswered, with the cause to report. */
export interface HostFactUnavailable {
  readonly fact: "materialisation";
  readonly cause: HostFactCause;
  readonly detail: string;
}

/** Host answer about materialised agents, or why it is missing. */
export type HostMaterialisation =
  | { readonly kind: "not-applicable" }
  | { readonly kind: "available"; readonly facts: AgentMaterialisation }
  | {
      readonly kind: "unavailable";
      readonly cause: HostFactCause;
      readonly detail: string;
    };

/** Reason a requested orchestrator cannot run the session. */
export type InvalidOrchestratorCause =
  | "unknown-unit"
  | "not-enabled"
  | "needs-missing"
  | "not-primary"
  | "not-default-agent";

/** Rejected orchestrator; primaries lists what could have run instead. */
export interface InvalidOrchestrator {
  readonly orchestrator: string;
  readonly cause: InvalidOrchestratorCause;
  readonly primaries: readonly string[];
}

/** Tells whether a profile resolved: absent, fully checked, or blocked. */
export type SelectionStatus = "disabled" | "ready" | "invalid";

/** Resolved names a unit may read while it builds its contributions. */
export interface SelectionFacts {
  readonly agents: readonly string[];
  readonly primaries: readonly string[];
  readonly tools: readonly string[];
  readonly orchestrator: string | undefined;
}

/** Frozen result; status invalid leaves orchestrator undefined. */
export interface Selection extends SelectionFacts {
  readonly chosen: readonly UnitDescriptor[];
  readonly status: SelectionStatus;
  readonly report: SelectionReport;
}

/** Keeps names whose mode is primary, preserving the input order. */
export function derivePrimaries(
  agents: string[],
  modes: Record<string, "primary" | "subagent">,
): string[] {
  return agents.filter((name) => modes[name] === "primary");
}

/** Inputs for planSelection; a null profile disables selection. */
export interface SelectionInput {
  profile: ModeProfile | null;
  units: readonly UnitDescriptor[];
  available: ReadonlySet<CapabilityKey>;
  agentModes: AgentModeMap;
  orchestrator?: string;
  materialisation?: HostMaterialisation;
}

function emptySelection(): Selection {
  return freezeSelection({
    chosen: [],
    agents: [],
    primaries: [],
    tools: [],
    orchestrator: undefined,
    status: "disabled",
    report: {
      selected: [],
      skipped: [],
      unknown: [],
      invalid: null,
      unmaterialised: [],
      hostFact: null,
    },
  });
}

function freezeSelection(selection: Selection): Selection {
  const report: SelectionReport = Object.freeze({
    selected: Object.freeze([...selection.report.selected]),
    skipped: Object.freeze(
      selection.report.skipped.map((skip) =>
        Object.freeze({
          name: skip.name,
          missing: Object.freeze([...skip.missing]),
        }),
      ),
    ),
    unknown: Object.freeze(
      selection.report.unknown.map((entry) => Object.freeze({ ...entry })),
    ),
    invalid:
      selection.report.invalid === null
        ? null
        : Object.freeze({
            orchestrator: selection.report.invalid.orchestrator,
            cause: selection.report.invalid.cause,
            primaries: Object.freeze([...selection.report.invalid.primaries]),
          }),
    unmaterialised: Object.freeze([...selection.report.unmaterialised]),
    hostFact:
      selection.report.hostFact === null
        ? null
        : Object.freeze({ ...selection.report.hostFact }),
  });
  return Object.freeze({
    agents: Object.freeze([...selection.agents]),
    primaries: Object.freeze([...selection.primaries]),
    tools: Object.freeze([...selection.tools]),
    orchestrator: selection.orchestrator,
    status: selection.status,
    chosen: Object.freeze([...selection.chosen]),
    report,
  });
}

function distinct(names: readonly string[]): string[] {
  return [...new Set(names)];
}

function missingNeeds(
  unit: UnitDescriptor,
  available: ReadonlySet<CapabilityKey>,
): string[] {
  return unit.needs.filter((key) => !available.has(key));
}

function indexChosen(
  chosen: readonly UnitDescriptor[],
): Map<UnitKind, Set<string>> {
  const index = new Map<UnitKind, Set<string>>();
  for (const unit of chosen) {
    let names = index.get(unit.kind);
    if (names === undefined) {
      names = new Set<string>();
      index.set(unit.kind, names);
    }
    names.add(unit.name);
  }
  return index;
}

function pruneMissingRequires(
  initial: UnitDescriptor[],
  skipped: SkippedUnit[],
): UnitDescriptor[] {
  let chosen = initial;
  for (;;) {
    const present = indexChosen(chosen);
    const next: UnitDescriptor[] = [];
    for (const unit of chosen) {
      const missing = unit.requires.filter(
        (ref) => !present.get(ref.kind)?.has(ref.name),
      );
      if (missing.length > 0) {
        skipped.push({
          name: unit.name,
          missing: missing.map((ref) => `${ref.kind}:${ref.name}`),
        });
        continue;
      }
      next.push(unit);
    }
    if (next.length === chosen.length) return next;
    chosen = next;
  }
}

function invalidCause(
  orchestrator: string,
  units: readonly UnitDescriptor[],
  profile: ModeProfile,
  skipped: readonly SkippedUnit[],
): InvalidOrchestratorCause {
  const declared = units.some(
    (unit) => unit.kind === "agent" && unit.name === orchestrator,
  );
  if (!declared) return "unknown-unit";
  if (!profile.agents.includes(orchestrator)) return "not-enabled";
  if (skipped.some((skip) => skip.name === orchestrator)) {
    return "needs-missing";
  }
  return "not-primary";
}

function orchestratorInvalid(
  orchestrator: string,
  primaries: readonly string[],
  materialisation: AgentMaterialisation | undefined,
  units: readonly UnitDescriptor[],
  profile: ModeProfile,
  skipped: readonly SkippedUnit[],
): InvalidOrchestrator | null {
  if (!primaries.includes(orchestrator)) {
    return {
      orchestrator,
      cause: invalidCause(orchestrator, units, profile, skipped),
      primaries,
    };
  }
  if (
    materialisation !== undefined &&
    !materialisation.defaultAgents.includes(orchestrator)
  ) {
    return { orchestrator, cause: "not-default-agent", primaries };
  }
  return null;
}

function answeredFacts(
  materialisation: HostMaterialisation | undefined,
): AgentMaterialisation | undefined {
  return materialisation?.kind === "available"
    ? materialisation.facts
    : undefined;
}

function unansweredFact(
  materialisation: HostMaterialisation | undefined,
): HostFactUnavailable | null {
  if (materialisation?.kind !== "unavailable") return null;
  return {
    fact: "materialisation",
    cause: materialisation.cause,
    detail: materialisation.detail,
  };
}

/** Picks enabled units whose needs and requires are met; the result is frozen. */
export function planSelection(input: SelectionInput): Selection {
  const { profile, units, available, agentModes, orchestrator } = input;
  const materialisation = input.materialisation;
  if (profile === null) return emptySelection();

  const candidates: UnitDescriptor[] = [];
  const skipped: SkippedUnit[] = [];
  const unknown: UnknownName[] = [];

  for (const unit of units) {
    const category = PROFILE_CATEGORY[unit.kind];
    if (!profile[category].includes(unit.name)) continue;
    const missing = missingNeeds(unit, available);
    if (missing.length > 0) {
      skipped.push({ name: unit.name, missing });
      continue;
    }
    candidates.push(unit);
  }

  const chosen = pruneMissingRequires(candidates, skipped);
  const selected = chosen.map((unit) => unit.name);

  const knownByCategory = new Map<SelectionCategory, Set<string>>(
    SELECTION_CATEGORIES.map((category) => [category, new Set<string>()]),
  );
  for (const unit of units) {
    knownByCategory.get(PROFILE_CATEGORY[unit.kind])?.add(unit.name);
  }
  for (const category of SELECTION_CATEGORIES) {
    for (const name of profile[category]) {
      if (!knownByCategory.get(category)?.has(name)) {
        unknown.push({ category, name });
      }
    }
  }

  const chosenByCategory = new Map<SelectionCategory, Set<string>>(
    SELECTION_CATEGORIES.map((category) => [category, new Set<string>()]),
  );
  for (const unit of chosen) {
    chosenByCategory.get(PROFILE_CATEGORY[unit.kind])?.add(unit.name);
  }
  const selectedNames = (category: SelectionCategory): string[] =>
    distinct(
      profile[category].filter((name) =>
        chosenByCategory.get(category)?.has(name),
      ),
    );

  const agents = selectedNames("agents");
  const primaries = derivePrimaries(agents, agentModes);
  const tools = selectedNames("tools");
  const chosenFacts = { chosen, agents, primaries, tools };

  const facts = answeredFacts(materialisation);
  const hostFact = unansweredFact(materialisation);
  const unmaterialised =
    facts === undefined
      ? []
      : agents.filter((name) => !facts.agents.includes(name));

  const invalid =
    orchestrator === undefined
      ? null
      : orchestratorInvalid(
          orchestrator,
          primaries,
          facts,
          units,
          profile,
          skipped,
        );

  const status: SelectionStatus =
    hostFact !== null || unmaterialised.length > 0 || invalid !== null
      ? "invalid"
      : "ready";

  return freezeSelection({
    ...chosenFacts,
    orchestrator: status === "ready" ? orchestrator : undefined,
    status,
    report: { selected, skipped, unknown, invalid, unmaterialised, hostFact },
  });
}
