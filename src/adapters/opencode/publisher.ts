import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ConfigSnapshot,
  ProcessScope,
} from "../../core/config-snapshot.js";
import type { ContextRuntime } from "../../core/context/runtime.js";
import { createContextRuntime } from "../../core/context/runtime.js";
import type { CleanupReport } from "../../core/lifecycle/index.js";
import type { Capabilities } from "../../core/ports/index.js";
import type { ProcessState } from "../../core/process-state.js";
import { filterDisjointVariants } from "../../core/prompt-variant.js";
import type { RuntimeOwner } from "../../core/runtime.js";
import { createSessionAgentResource } from "../../core/session/agent.js";
import {
  contextSessionResources,
  createSessionResourceCatalog,
} from "../../core/session/resources.js";
import { scanSkillDirectories } from "../../core/skills.js";
import { log } from "../../utils/logger.js";
import { buildInfraHooks } from "./infra-hooks.js";
import {
  createOpenCodeLifecycleWiring,
  type OpenCodeLifecycleWiring,
  withSessionWork,
} from "./lifecycle-wiring.js";
import { assembleProfileHooks } from "./profile-hooks.js";
import { createOpenCodeHostServices, sessionScopeState } from "./services.js";

const SKILLS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../skills",
);

/** Test seams for start: context runtime, exec capability, and skill scan. */
export interface OpenCodeStartOverrides {
  zdebugExec?: Partial<Capabilities>["zdebugExec"];
  contextRuntime?: ContextRuntime;
  scanSkills?: (profileSkills: readonly string[]) => string[];
}

/** Hooks built before publication, plus the dispose that releases them. */
export interface OpenCodeStartPrepared {
  readonly hooks: Record<string, any>;
  readonly dispose: () => Promise<CleanupReport>;
}

/** Published hooks; dispose releases the extension and session scopes. */
export type OpenCodeStartPublication = Record<string, any> & {
  dispose(): Promise<CleanupReport>;
};

type OpenCodeExtensionDeclarations = ReturnType<
  typeof createOpenCodeHostServices
>["extension"];

/** Inputs that bind the plugin runtime to one host process scope. */
export interface OpenCodeRuntimeInput {
  readonly scope: ProcessScope<ConfigSnapshot>;
  readonly process: ProcessState;
  readonly pluginInput: any;
  readonly overrides?: OpenCodeStartOverrides;
}

interface OpenCodeStartInput {
  readonly client: any;
  readonly process: ProcessState;
  readonly contextRuntime: ContextRuntime;
  readonly lifecycle: OpenCodeLifecycleWiring<OpenCodeExtensionDeclarations>;
  readonly stop: () => Promise<CleanupReport>;
  readonly overrides?: OpenCodeStartOverrides;
}

/** Builds the runtime owner; stop releases every scope the plugin opened. */
export function createOpenCodeRuntime(
  input: OpenCodeRuntimeInput,
): RuntimeOwner<OpenCodeStartPrepared, OpenCodeStartPublication> {
  const { scope, process, pluginInput, overrides } = input;
  const client = pluginInput.client;
  const directory: string = pluginInput.directory ?? "";

  const contextRuntime = overrides?.contextRuntime ?? createContextRuntime();
  const sessionCatalog = createSessionResourceCatalog([
    ...contextSessionResources(contextRuntime),
    createSessionAgentResource(process.sessionAgents),
  ]);

  const hostServices = createOpenCodeHostServices({
    scope,
    client,
    directory,
    process,
    contextRuntime,
    sessionCatalog,
    ...(overrides?.zdebugExec === undefined
      ? {}
      : { zdebugExec: overrides.zdebugExec }),
  });
  const lifecycle = createOpenCodeLifecycleWiring({
    extensionServices: hostServices.extension,
    sessionServices: hostServices.session,
    sessionCatalog,
  });

  const stop = (): Promise<CleanupReport> => lifecycle.dispose();

  return {
    publisher: {
      prepare: () =>
        prepareOpenCodeStart({
          client,
          process,
          contextRuntime,
          lifecycle,
          stop,
          ...(overrides === undefined ? {} : { overrides }),
        }),
      publish: (prepared) => ({
        ...prepared.hooks,
        dispose: prepared.dispose,
      }),
    },
    stop,
  };
}

async function prepareOpenCodeStart(
  input: OpenCodeStartInput,
): Promise<OpenCodeStartPrepared> {
  const { client, process, contextRuntime, lifecycle, stop, overrides } = input;
  const scanSkills =
    overrides?.scanSkills ??
    ((profileSkills: readonly string[]) =>
      scanSkillDirectories(SKILLS_DIR, [...profileSkills]));

  const { services } = await lifecycle.activateExtension();
  const { capabilities, composition } = services;
  const { composed, selection } = composition;
  const { resolveAgent } = capabilities;
  const values = capabilities.values;

  const skillPaths = scanSkills(composed.skills.map((skill) => skill.name));

  const selectionHooks = assembleProfileHooks(
    composed,
    values,
    selection,
    skillPaths,
  );

  const contributedVariants = composed.agents.flatMap((agent) =>
    (agent.promptVariants ?? []).map((pair) => ({ agent: agent.name, pair })),
  );
  const { kept: promptVariants, dropped } = filterDisjointVariants(
    contributedVariants.map((item) => item.pair),
  );
  if (dropped.length > 0) {
    const droppedPairs = new Set(dropped);
    const sources = [
      ...new Set(
        contributedVariants
          .filter((item) => droppedPairs.has(item.pair))
          .map((item) => item.agent),
      ),
    ];
    log.warn({
      hook: "prompt-variant",
      event: "conflict_dropped",
      dropped: dropped.length,
      sources,
    });
  }

  const sessions = {
    sessionState: async (sessionID: string | null | undefined) =>
      sessionScopeState(await lifecycle.ensureSession(sessionID)),
    handleEvent: (event: unknown) => lifecycle.handleEvent(event),
  };

  const hooks = {
    ...buildInfraHooks({
      client,
      sessionAgents: process.sessionAgents,
      resolveAgent,
      promptVariants,
      orchestrator: selection.orchestrator,
      sessions,
      contextRuntime,
    }),
    ...selectionHooks,
  };

  return {
    hooks: withSessionWork(hooks, lifecycle),
    dispose: stop,
  };
}
