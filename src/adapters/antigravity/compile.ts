import { resolve } from "node:path";
import { assemble, capabilityBindings } from "../../core/compose.js";
import {
  parseAutoDebugConfig,
  parseContinuationConfig,
  parseLimits,
} from "../../core/config-parse.js";
import type { AgentModeMap, ModeProfile } from "../../core/config-types.js";
import { ORCHESTRATOR_AGENT_NAME } from "../../core/orchestrator.js";
import { isRecord } from "../../core/records.js";
import type { Selection, SelectionCategory } from "../../core/selection.js";
import type { UnitDescriptor } from "../../core/unit.js";
import { discoverSkillUnits, REGISTRY } from "../../registry.js";
import { DECLARED_SKILL_UNITS } from "../../skills/index.js";
import { agentsComponent } from "./agents.js";
import { hooksComponent } from "./hooks.js";
import { renderPluginManifest } from "./manifest.js";
import type {
  AntigravityCompileInput,
  AntigravityRuntimeState,
  BundlePlan,
  CleanSpec,
  PluginComponent,
  SummaryItem,
} from "./types.js";

export const ANTIGRAVITY_COMPONENTS: readonly PluginComponent[] = [
  agentsComponent,
  hooksComponent,
];

const NON_SKILL_UNITS: readonly UnitDescriptor[] = REGISTRY.filter(
  (unit) => unit.kind !== "skill",
);

function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function extractProfile(
  runtimeState: AntigravityRuntimeState,
): ModeProfile | null {
  if (!isRecord(runtimeState) || !isRecord(runtimeState.profile)) {
    return null;
  }
  const mode =
    typeof runtimeState.mode === "string" && runtimeState.mode.trim().length > 0
      ? runtimeState.mode.trim()
      : "";
  if (mode.length === 0) return null;
  const rawProfile = runtimeState.profile as unknown as Record<string, unknown>;
  return {
    name: mode,
    agents: readStringList(rawProfile.agents),
    skills: readStringList(rawProfile.skills),
    hooks: readStringList(rawProfile.hooks),
    tools: readStringList(rawProfile.tools),
    commands: readStringList(rawProfile.commands),
  };
}

function formatInvalidSelectionWarning(
  mode: string,
  selection: Selection,
): string {
  const invalid = selection.report.invalid;
  const prefix = `[profiles.${mode}]`;
  if (invalid?.cause === "not-enabled") {
    return `${prefix} 未启用主代理 ${invalid.orchestrator}，跳过 Antigravity 插件导出`;
  }
  if (invalid?.cause === "not-primary") {
    return `${prefix} 中的 ${invalid.orchestrator} 未配置为 primary 模式，跳过 Antigravity 插件导出`;
  }
  return `${prefix} 主代理配置无效（${invalid?.cause ?? "unknown"}），跳过 Antigravity 插件导出`;
}

function buildAgentModes(agents: unknown): AgentModeMap {
  if (!isRecord(agents)) return {};
  const modes: AgentModeMap = {};
  for (const [name, cfg] of Object.entries(agents)) {
    if (isRecord(cfg) && (cfg.mode === "primary" || cfg.mode === "subagent")) {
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
    for (const category of component.categories ?? []) {
      categories.add(category);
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

function formatSummaryNotice(items: readonly SummaryItem[]): string | null {
  const counts = new Map<string, SummaryItem>();
  for (const item of items) {
    if (item.count <= 0) continue;
    const prev = counts.get(item.singular);
    counts.set(item.singular, {
      singular: item.singular,
      plural: prev?.plural ?? item.plural,
      count: (prev?.count ?? 0) + item.count,
    });
  }
  if (counts.size === 0) return null;
  const parts = [...counts.values()].map((item) => {
    const unit =
      item.count === 1 ? item.singular : (item.plural ?? `${item.singular}s`);
    return `${item.count} ${unit}`;
  });
  return `Antigravity 插件: ${parts.join(", ")}`;
}

export interface CompileBundleOptions {
  readonly units?: readonly UnitDescriptor[];
  readonly components?: readonly PluginComponent[];
}

export async function compileAntigravityBundle(
  input: AntigravityCompileInput,
  options: CompileBundleOptions = {},
): Promise<BundlePlan> {
  const units = options.units ?? [
    ...NON_SKILL_UNITS,
    ...discoverSkillUnits(
      resolve(input.projectDir, "skills"),
      DECLARED_SKILL_UNITS,
    ),
  ];
  const components = options.components ?? ANTIGRAVITY_COMPONENTS;

  const warnings: string[] = [];
  const summaryItems: SummaryItem[] = [];
  const writes: Record<string, string> = {};
  const copies: Record<string, string> = {};
  const cleans: CleanSpec[] = [];

  const rawRuntime = isRecord(input.runtimeState.runtime)
    ? input.runtimeState.runtime
    : undefined;
  const rawValidation = rawRuntime?.validation;
  let validation: Record<string, unknown> | undefined;
  if (isRecord(rawValidation)) {
    validation = rawValidation;
  } else if (rawValidation != null) {
    warnings.push(
      `[runtime.validation] 配置无效（${JSON.stringify(rawValidation)}），跳过字数限制`,
    );
  }
  const limits = parseLimits({ validation }, (key, value) => {
    warnings.push(
      `[runtime.validation].${key} 的值无效（${JSON.stringify(value)}），跳过字数限制`,
    );
  });
  const continuationConfig = parseContinuationConfig(rawRuntime);
  if (rawRuntime?.continuation != null && continuationConfig === undefined) {
    warnings.push("[runtime.continuation] 配置无效，跳过 todo-continuation");
  }
  const autoDebugConfig = parseAutoDebugConfig(rawRuntime);
  if (rawRuntime?.autodebug != null && autoDebugConfig === undefined) {
    warnings.push("[runtime.autodebug] 配置无效，跳过 auto-debug");
  }
  const hooksEnabled = components.some(
    (component) => component.name === "hooks",
  );
  const bindings = capabilityBindings({
    values: hooksEnabled
      ? {
          limits,
          directory: "",
          resolveAgent: () => undefined,
          ...(continuationConfig !== undefined ? { continuationConfig } : {}),
          ...(autoDebugConfig !== undefined ? { autoDebugConfig } : {}),
        }
      : { limits },
  });
  const profile = extractProfile(input.runtimeState);
  const hasAgentsCategory = components.some((component) =>
    component.categories?.includes("agents"),
  );
  const scopedProfile =
    profile === null ? null : scopeProfileToComponents(profile, components);
  const { selection, composed } = assemble({
    profile: scopedProfile,
    units,
    bindings,
    agentModes: buildAgentModes(input.runtimeState.agents),
    ...(hasAgentsCategory ? { orchestrator: ORCHESTRATOR_AGENT_NAME } : {}),
  });

  if (selection.status === "disabled") {
    return { writes: {}, copies: {}, cleans: [], warnings, notices: [] };
  }

  for (const entry of selection.report.unknown) {
    warnings.push(
      `[profiles.${profile?.name ?? ""}] 中未知的 ${entry.category} 项: ${entry.name}，跳过`,
    );
  }

  if (selection.status === "invalid") {
    warnings.push(
      formatInvalidSelectionWarning(profile?.name ?? "", selection),
    );
    return { writes: {}, copies: {}, cleans: [], warnings, notices: [] };
  }

  const ctx = {
    input,
    selection,
    composed,
    limits,
    hooksEnabled,
    continuationConfig,
    autoDebugConfig,
  };

  for (const component of components) {
    const delta = await component.compile(ctx);
    if (delta.writes) Object.assign(writes, delta.writes);
    if (delta.copies) Object.assign(copies, delta.copies);
    if (delta.cleans) cleans.push(...delta.cleans);
    if (delta.warnings) warnings.push(...delta.warnings);
    if (delta.summary) summaryItems.push(...delta.summary);
  }

  if (Object.keys(writes).length === 0 && Object.keys(copies).length === 0) {
    return { writes: {}, copies: {}, cleans: [], warnings, notices: [] };
  }

  const notice = formatSummaryNotice(summaryItems);
  return {
    writes: {
      ...writes,
      "plugin.json": renderPluginManifest(input.version),
    },
    copies,
    cleans,
    warnings,
    notices: notice === null ? [] : [notice],
  };
}
