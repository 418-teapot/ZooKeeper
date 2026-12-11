import assert from "node:assert/strict";
import {
  createPiScope,
  type PiProcessScope,
} from "../../src/adapters/pi/config.js";
import {
  _resetPiProcessStateForTesting,
  createPiProcessState,
  type PiProcessState,
} from "../../src/adapters/pi/process.js";
import { createPiRuntime } from "../../src/adapters/pi/publisher.js";

import type { ExtensionAPI } from "../../src/adapters/pi/types.js";
import {
  buildPiCapabilities,
  type PiStartOptions,
  type PiStartPrepared,
} from "../../src/adapters/pi/wire.js";
import {
  type ComposedResult,
  defineCompositionService,
} from "../../src/core/compose.js";
import type { ModeProfile } from "../../src/core/config-types.js";
import {
  createLifecycleKernel,
  defineExtensionService,
} from "../../src/core/lifecycle/index.js";
import { ORCHESTRATOR_AGENT_NAME } from "../../src/core/orchestrator.js";
import type { ToolHost } from "../../src/core/ports/tool-host.js";
import {
  MAIN_ORIGIN,
  type RuntimeHandle,
  type RuntimeOrigin,
  startRuntime,
} from "../../src/core/runtime.js";
import type { Selection } from "../../src/core/selection.js";
import { REGISTRY } from "../../src/registry.js";
import { _resetForTesting } from "../../src/utils/logger.js";
import { POLY_RUNTIME as BASE_POLY_RUNTIME } from "./config.js";
import { colorTag, makeTheme, stubTui } from "./theme.js";

export const POLY_PROFILE = {
  agents: ["dolphin", "mola", "beaver", "lynx", "spider", "eagle", "kiwi"],
  skills: [
    "beaver-tdd",
    "code-review",
    "first-principles",
    "git-commit",
    "grill",
    "kiwi-distill",
    "kiwi-verify",
    "mola-plan",
    "wiki-ingest",
    "wiki-query",
    "wiki-verify",
  ],
  hooks: [
    "subagent-prompt",
    "subagent-delegation",
    "direct-work-nudge",
    "post-subagent-nudge",
    "json-error-nudge",
    "context-pruning",
  ],
  tools: ["compress", "decompress"],
  commands: ["go", "switch"],
};

export const POLY_RUNTIME = {
  ...BASE_POLY_RUNTIME,
  validation: { context_word_limit: 200, prompt_word_limit: 500 },
};

export const MODES_RAW = {
  mode: "poly",
  profile: POLY_PROFILE,
  agents: {
    dolphin: { mode: "primary" },
    mola: { mode: "primary" },
    beaver: { mode: "subagent" },
    lynx: { mode: "subagent" },
    spider: { mode: "subagent" },
    eagle: { mode: "subagent" },
    kiwi: { mode: "subagent" },
  },
};

export const COLORS_RAW = {
  mode: "poly",
  profile: POLY_PROFILE,
  agents: {
    dolphin: { mode: "primary", color: "#66CCFF" },
    mola: { mode: "primary", color: "#FFA500" },
    beaver: { mode: "subagent", color: "#39C5BB" },
    lynx: { mode: "subagent", color: "#FFE211" },
    eagle: { mode: "subagent", color: "#961E32" },
    spider: { mode: "subagent", color: null },
    kiwi: { mode: "subagent", color: null },
  },
};

export const SESSION_CTX = { sessionManager: { getSessionId: () => "sess-1" } };

export const PI_AGENT_MODELS: Record<string, string> = {
  dolphin: "MoonShot/k3.1-pro",
  mola: "MoonShot/k3.1-pro",
  beaver: "OpenCodeGo/deepseek-v4.1-flash",
  lynx: "OpenCodeGo/deepseek-v4.1-flash",
  spider: "OpenCodeGo/deepseek-v4.1-flash",
  eagle: "OpenCodeGo/deepseek-v4.1-flash",
  kiwi: "MoonShot/k3.1-pro",
};

export function piScope(
  runtimeConfig: any,
  rawConfig: any = {},
  subagentModels: Record<string, string> = PI_AGENT_MODELS,
): PiProcessScope {
  return createPiScope({ runtimeConfig, rawConfig, subagentModels });
}

export interface PiComposition {
  readonly composed: ComposedResult;
  readonly selection: Selection;
  readonly profile: ModeProfile | null;
  readonly resolveAgent: (sessionID: string) => string | undefined;
  readonly resolveCallerAgent: (
    sessionID: string,
  ) => Promise<string | undefined>;
}

export async function composePi(
  scope: PiProcessScope,
  deps?: NonNullable<Parameters<typeof buildPiCapabilities>[2]>,
  process: PiProcessState = createPiProcessState(),
): Promise<PiComposition> {
  const capabilities = defineExtensionService({
    name: "capabilities",
    deps: [],
    create: () => buildPiCapabilities(scope, process, deps),
  });
  const composition = defineCompositionService({
    scope,
    capabilities,
    units: REGISTRY,
    orchestrator: ORCHESTRATOR_AGENT_NAME,
  });
  const kernel = createLifecycleKernel({
    extension: [capabilities, composition],
    session: [],
  });
  const extension = await kernel.ensureExtension();
  assert.ok(extension, "the composition scope is created");
  const provision = extension.services.capabilities;
  return {
    composed: extension.services.composition.composed,
    selection: extension.services.composition.selection,
    profile: scope.snapshot.modeProfile,
    resolveAgent: provision.resolveAgent,
    resolveCallerAgent: provision.resolveCallerAgent,
  };
}

export function startPiRuntime(
  scope: PiProcessScope,
  pi?: unknown,
  overrides?: PiStartOptions,
  process: PiProcessState = createPiProcessState(),
  origin: RuntimeOrigin = MAIN_ORIGIN,
): Promise<RuntimeHandle<PiStartPrepared>> {
  return startRuntime({
    scope,
    origin,
    createRuntime: ({ scope: startScope, origin: startOrigin }) =>
      createPiRuntime({
        scope: startScope,
        origin: startOrigin,
        process,
        ...(pi === undefined ? {} : { pi: pi as ExtensionAPI }),
        ...(overrides === undefined ? {} : { overrides }),
      }),
  });
}

export async function startPi(
  scope: PiProcessScope,
  pi?: unknown,
  overrides?: PiStartOptions,
  process: PiProcessState = createPiProcessState(),
): Promise<PiStartPrepared> {
  return (await startPiRuntime(scope, pi, overrides, process)).publication;
}

export function mockApi(): {
  handlers: Record<string, (...args: any[]) => unknown>;
  tools: unknown[];
  commands: Array<{ name: string; description?: string; handler: unknown }>;
  shortcuts: Array<{
    shortcut: string;
    description?: string;
    handler: (ctx: unknown) => unknown;
  }>;
  appendedEntries: Array<{ customType: string; data?: unknown }>;
  renderers: Array<{ customType: string; renderer: unknown }>;
  activeTools: string[];
  on(event: string, handler: (...args: any[]) => unknown): void;
  registerTool(tool: unknown): void;
  registerCommand(name: string, options: unknown): void;
  registerShortcut(shortcut: string, options: unknown): void;
  appendEntry(customType: string, data?: unknown): void;
  getActiveTools(): string[];
  setActiveTools(toolNames: string[]): void;
  registerEntryRenderer(customType: string, renderer: unknown): void;
} {
  const handlers: Record<string, (...args: any[]) => unknown> = {};
  const tools: unknown[] = [];
  const commands: Array<{
    name: string;
    description?: string;
    handler: unknown;
  }> = [];
  const shortcuts: Array<{
    shortcut: string;
    description?: string;
    handler: (ctx: unknown) => unknown;
  }> = [];
  const appendedEntries: Array<{ customType: string; data?: unknown }> = [];
  const renderers: Array<{ customType: string; renderer: unknown }> = [];
  const activeTools: string[] = [];
  return {
    on(event, handler) {
      handlers[event] = handler;
    },
    registerTool(tool) {
      tools.push(tool);
    },
    registerCommand(name, options) {
      const opts = options as { description?: string; handler: unknown };
      commands.push({
        name,
        description: opts.description,
        handler: opts.handler,
      });
    },
    registerShortcut(shortcut, options) {
      const opts = options as {
        description?: string;
        handler: (ctx: unknown) => unknown;
      };
      shortcuts.push({
        shortcut,
        description: opts.description,
        handler: opts.handler,
      });
    },
    appendEntry(customType, data) {
      appendedEntries.push({ customType, data });
    },
    getActiveTools() {
      return activeTools;
    },
    setActiveTools(toolNames) {
      activeTools.length = 0;
      activeTools.push(...toolNames);
    },
    registerEntryRenderer(customType, renderer) {
      renderers.push({ customType, renderer });
    },
    handlers,
    tools,
    commands,
    shortcuts,
    appendedEntries,
    renderers,
    activeTools,
  };
}

export function joinedText(
  result: { content?: { type: string; text?: string }[] } | undefined,
): string {
  return (result?.content ?? [])
    .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
    .join("");
}

export function resetPiTestState(): void {
  _resetForTesting();
  _resetPiProcessStateForTesting();
  delete process.env.ZOO_RUNTIME_FILE;
}

export function fakePiToolHost(): ToolHost {
  return {
    async notify(): Promise<void> {},
  };
}

export const WIDGET_THEME = makeTheme({ fg: colorTag });

export const WIDGET_TUI = stubTui();

export function renderZooWidget(
  calls: Array<[string, unknown]>,
  width = 80,
  tui: unknown = WIDGET_TUI,
): { lines: string[]; dispose(): void } {
  const entry = calls.find(([k]) => k === "zoo");
  assert.ok(entry, "zoo widget must be registered");
  assert.equal(
    typeof entry[1],
    "function",
    "zoo widget content must be a component factory",
  );
  const factory = entry[1] as (
    tui: unknown,
    theme: unknown,
  ) => { render(width: number): string[]; dispose?(): void };
  const component = factory(tui, WIDGET_THEME);
  return {
    lines: component.render(width),
    dispose: () => component.dispose?.(),
  };
}
