import type { CleanupReport } from "../../core/lifecycle/index.js";
import type { RuntimeOrigin, RuntimeOwner } from "../../core/runtime.js";
import { startRuntime } from "../../core/runtime.js";
import type { PiProcessScope } from "./config.js";
import type { PiProcessState } from "./process.js";
import { registerPiHandlers } from "./registration.js";
import type { ExtensionAPI } from "./types.js";
import {
  createPiRuntimeInstance,
  type PiStartOptions,
  type PiStartPrepared,
  preparePiStart,
} from "./wire.js";

/** Registers prepared tools, commands, renderers and handlers on pi. */
export function publishPiStart(
  pi: ExtensionAPI | undefined,
  prepared: PiStartPrepared,
): PiStartPrepared {
  if (pi?.registerTool) {
    for (const tool of prepared.tools) {
      pi.registerTool(
        tool as unknown as Parameters<ExtensionAPI["registerTool"]>[0],
      );
    }
  }
  if (pi?.registerCommand) {
    for (const command of prepared.commands) {
      pi.registerCommand(command.name, {
        description: command.description,
        handler: command.handler,
      });
    }
  }
  if (pi?.registerEntryRenderer) {
    pi.registerEntryRenderer(
      "zoo-notice",
      prepared.noticeRenderer as unknown as Parameters<
        ExtensionAPI["registerEntryRenderer"]
      >[1],
    );
    pi.registerEntryRenderer(
      "zoo-view",
      prepared.viewRenderer as unknown as Parameters<
        ExtensionAPI["registerEntryRenderer"]
      >[1],
    );
  }
  if (pi !== undefined) registerPiHandlers(pi, prepared);
  return prepared;
}

/** Host API, scope, process state, and overrides a pi runtime starts from. */
export interface PiRuntimeInput {
  readonly scope: PiProcessScope;
  readonly origin: RuntimeOrigin;
  readonly process: PiProcessState;
  readonly pi?: ExtensionAPI;
  readonly overrides?: PiStartOptions;
}

/** Creates the pi runtime owner with its publisher and stop handle. */
export function createPiRuntime(
  input: PiRuntimeInput,
): RuntimeOwner<PiStartPrepared, PiStartPrepared> {
  const { scope, origin, process, pi, overrides } = input;
  const options: PiStartOptions = {
    ...overrides,
    ...(pi === undefined
      ? {}
      : {
          childRuntime: (
            onClose: (close: () => Promise<CleanupReport>) => void,
            agent: string,
          ) =>
            buildPiSubagentExtension(scope, {
              agent,
              process,
              ...(overrides?.entryPath !== undefined
                ? { entryPath: overrides.entryPath }
                : {}),
              onClose,
            }),
        }),
  };
  const instance = createPiRuntimeInstance({
    scope,
    origin,
    process,
    ...(pi === undefined ? {} : { piApi: pi }),
    overrides: options,
  });
  return {
    publisher: {
      prepare: () =>
        preparePiStart({
          scope,
          origin,
          process,
          ...(pi === undefined ? {} : { piApi: pi }),
          overrides: options,
          instance,
        }),
      publish: (prepared) => publishPiStart(pi, prepared),
    },
    stop: instance.stop,
  };
}

/** Builds the pi extension that starts a subagent runtime. */
export function buildPiSubagentExtension(
  scope: PiProcessScope,
  options: {
    agent: string;
    process: PiProcessState;
    entryPath?: string;
    onClose?: (close: () => Promise<CleanupReport>) => void;
  },
): (pi: ExtensionAPI) => Promise<void> {
  return async (childPi: ExtensionAPI): Promise<void> => {
    const handle = await startRuntime({
      scope,
      origin: { kind: "subagent", agent: options.agent },
      createRuntime: ({ scope: childScope, origin }) =>
        createPiRuntime({
          scope: childScope,
          origin,
          process: options.process,
          pi: childPi,
          ...(options.entryPath === undefined
            ? {}
            : { overrides: { entryPath: options.entryPath } }),
        }),
    });
    options.onClose?.(handle.stop);
  };
}
