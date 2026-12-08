import { resolve } from "node:path";
import { capabilityBindings } from "../../core/bindings.js";
import { buildComposition } from "../../core/compose.js";
import type { AgentModeMap, ModeProfile } from "../../core/config-types.js";
import { planSelection, type SelectionCategory } from "../../core/selection.js";
import type { UnitDescriptor } from "../../core/unit.js";
import { discoverSkillUnits, REGISTRY } from "../../registry.js";
import { agentsComponent } from "./agents.js";
import { renderPluginManifest } from "./manifest.js";
import { skillsComponent } from "./skills.js";
import type {
  AntigravityAgentConfig,
  AntigravityCompileInput,
  BundlePlan,
  CleanSpec,
  PluginComponent,
} from "./types.js";

export const ANTIGRAVITY_COMPONENTS: readonly PluginComponent[] = [
  agentsComponent,
  skillsComponent,
];

const NON_SKILL_UNITS: readonly UnitDescriptor[] = REGISTRY.filter(
  (unit) => unit.kind !== "skill",
);

function buildAgentModes(
  agents: Record<string, AntigravityAgentConfig>,
): AgentModeMap {
  const modes: AgentModeMap = {};
  for (const [name, cfg] of Object.entries(agents)) {
    if (cfg.mode === "primary" || cfg.mode === "subagent") {
      modes[name] = cfg.mode;
    }
  }
  return modes;
}

function scopeProfileToComponents(
  profile: ModeProfile,
  components: readonly PluginComponent[],
): ModeProfile {
  const categories = new Set<SelectionCategory>();
  for (const component of components) {
    if (component.category !== undefined) {
      categories.add(component.category);
    }
  }
  return {
    name: profile.name,
    agents: categories.has("agents") ? profile.agents : [],
    skills: categories.has("skills") ? profile.skills : [],
    hooks: categories.has("hooks") ? profile.hooks : [],
    tools: categories.has("tools") ? profile.tools : [],
    commands: categories.has("commands") ? profile.commands : [],
  };
}

export interface CompileBundleOptions {
  readonly units?: readonly UnitDescriptor[];
  readonly components?: readonly PluginComponent[];
}

export function compileAntigravityBundle(
  input: AntigravityCompileInput,
  options: CompileBundleOptions = {},
): BundlePlan {
  const units = options.units ?? [
    ...NON_SKILL_UNITS,
    ...discoverSkillUnits(resolve(input.projectDir, "skills")),
  ];
  const components = options.components ?? ANTIGRAVITY_COMPONENTS;

  const warnings: string[] = [];
  const notices: string[] = [];
  const writes: Record<string, string> = {};
  const copies: Record<string, string> = {};
  const cleans: CleanSpec[] = [];

  const bindings = capabilityBindings({ values: {} });
  const selection = planSelection({
    profile: scopeProfileToComponents(input.profile, components),
    units,
    available: bindings.keys,
    agentModes: buildAgentModes(input.agents),
  });

  for (const entry of selection.report.unknown) {
    warnings.push(
      `[zoo.mode.${input.profile.name}] 中未知的 ${entry.category} 项: ${entry.name}，跳过`,
    );
  }

  const composed = buildComposition(selection, bindings.bind());
  const ctx = { input, selection, composed };

  for (const component of components) {
    const delta = component.compile(ctx);
    if (delta.writes) Object.assign(writes, delta.writes);
    if (delta.copies) Object.assign(copies, delta.copies);
    if (delta.cleans) cleans.push(...delta.cleans);
    if (delta.warnings) warnings.push(...delta.warnings);
    if (delta.notices) notices.push(...delta.notices);
  }

  if (Object.keys(writes).length === 0 && Object.keys(copies).length === 0) {
    return { writes: {}, copies: {}, cleans: [], warnings, notices };
  }

  return {
    writes: {
      ...writes,
      "plugin.json": renderPluginManifest(input.version),
    },
    copies,
    cleans,
    warnings,
    notices,
  };
}
