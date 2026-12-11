import type { ComposedResult } from "../../core/compose.js";
import { runIsolated } from "../../core/compose.js";
import type { WorkPermit } from "../../core/lifecycle/index.js";
import type { Capabilities } from "../../core/ports/index.js";
import type { Selection } from "../../core/selection.js";
import {
  collectToolDefinitionChanges,
  createToolDefinitionView,
  runToolDefinitionContributions,
} from "../../core/tool-definition.js";
import type {
  AfterExecInput,
  AfterExecOutput,
  CommandInput,
  TextCompleteInput,
  TextCompleteOutput,
  ToolDefinitionView,
  TransformOutput,
} from "../../core/unit.js";
import { log } from "../../utils/logger.js";
import { createConfigHook } from "./config.js";

/** Tool call as seen before execution. */
export interface ToolBeforeInput {
  tool: string;
  sessionID: string;
  callID: string;
}

/** Mutable argument object that before hooks may rewrite. */
export interface ToolBeforeOutput {
  args?: Record<string, unknown>;
}

/** Cancel signal this hook throws; the host only stops on a throw. */
export const COMMAND_HANDLED = new Error(
  "command handled — no user message needed",
);

function normalizeToolName(name: string): string {
  return name === "task" ? "subagent" : name;
}

interface OpenCodeToolDefinitionInput {
  toolID: string;
}

interface OpenCodeToolDefinitionOutput {
  description: string;
  parameters: Record<string, unknown>;
}

function nativeProperties(
  output: OpenCodeToolDefinitionOutput,
): Record<string, unknown> | undefined {
  const parameters =
    output.parameters && typeof output.parameters === "object"
      ? (output.parameters as { properties?: unknown }).properties
      : undefined;
  return parameters && typeof parameters === "object"
    ? (parameters as Record<string, unknown>)
    : undefined;
}

function applyToolDefinitionView(
  view: ToolDefinitionView,
  output: OpenCodeToolDefinitionOutput,
): void {
  const parameters = nativeProperties(output);
  const changes = collectToolDefinitionChanges(
    view,
    output.description,
    parameters,
  );
  if (changes.description !== undefined) {
    output.description = changes.description;
  }
  if (parameters === undefined) return;
  for (const [key, description] of Object.entries(changes.args)) {
    const property = parameters[key];
    if (property !== null && typeof property === "object") {
      (property as { description?: unknown }).description = description;
    }
  }
}

function transformSessionID(output: TransformOutput): string {
  const first = (
    output.messages as
      | Array<{ info?: { sessionID?: unknown } }>
      | null
      | undefined
  )?.[0];
  const id = first?.info?.sessionID;
  return typeof id === "string" ? id : "";
}

/** Assembles profile hooks; absent contributions add no hook key. */
export function assembleProfileHooks(
  composed: ComposedResult,
  deps: Partial<Capabilities>,
  selection: Selection,
  skillPaths: readonly string[],
): Record<string, any> {
  return {
    config: createConfigHook(composed, deps, selection, skillPaths),

    ...(Object.keys(composed.tools).length > 0 ? { tool: composed.tools } : {}),

    ...(composed.transform.length > 0
      ? {
          async "experimental.chat.messages.transform"(
            _input: Record<string, never>,
            output: TransformOutput,
            permit?: WorkPermit,
          ) {
            await runIsolated(
              composed.transform,
              (handler) => handler.handle(output, undefined, permit),
              { sessionID: transformSessionID(output) },
            );
          },
        }
      : {}),

    ...(composed.textComplete.length > 0
      ? {
          async "experimental.text.complete"(
            input: TextCompleteInput,
            output: TextCompleteOutput,
          ) {
            await runIsolated(
              composed.textComplete,
              (handler) => handler.handle(input, output),
              { sessionID: input.sessionID, callId: input.partID },
            );
          },
        }
      : {}),

    ...(composed.toolDefinition.length > 0
      ? {
          async "tool.definition"(
            input: OpenCodeToolDefinitionInput,
            output: OpenCodeToolDefinitionOutput,
          ) {
            const view = createToolDefinitionView(
              normalizeToolName(input.toolID),
              output.description,
              nativeProperties(output),
            );
            await runToolDefinitionContributions(view, composed.toolDefinition);
            applyToolDefinitionView(view, output);
          },
        }
      : {}),

    ...(composed.gate !== null
      ? {
          async "tool.execute.before"(
            input: ToolBeforeInput,
            output: ToolBeforeOutput,
          ) {
            const mapped: ToolBeforeInput = {
              ...input,
              tool: normalizeToolName(input.tool),
            };
            if (composed.gate !== null && mapped.tool === "subagent") {
              const caller =
                composed.gateNeedsCaller &&
                deps.resolveCallerAgent !== undefined
                  ? await deps.resolveCallerAgent(mapped.sessionID)
                  : undefined;
              const target =
                typeof output.args?.subagent_type === "string"
                  ? output.args.subagent_type
                  : undefined;
              const prompt =
                typeof output.args?.prompt === "string"
                  ? output.args.prompt
                  : undefined;
              const refusal = composed.gate({ caller, target, prompt });
              if (refusal !== null) {
                log.warn({
                  hook: "delegation",
                  event: "gate_blocked",
                  sessionId: mapped.sessionID,
                  callId: mapped.callID,
                  caller: caller ?? null,
                  target: target ?? null,
                  judge: refusal.judge,
                  reason: refusal.reason,
                  ...(refusal.cause !== undefined
                    ? { cause: refusal.cause }
                    : {}),
                });
                throw new Error(refusal.reason);
              }
            }
          },
        }
      : {}),

    ...(composed.afterExec.length > 0
      ? {
          async "tool.execute.after"(
            input: AfterExecInput,
            output: AfterExecOutput,
          ) {
            const mapped: AfterExecInput = {
              ...input,
              tool: normalizeToolName(input.tool),
            };
            await runIsolated(
              composed.afterExec,
              (handler) => handler.handle(mapped, output),
              { sessionID: mapped.sessionID, callId: mapped.callID },
            );
          },
        }
      : {}),

    ...(Object.keys(composed.commands).length > 0
      ? {
          // Throwing is the only cancel signal OpenCode honours for this hook.
          async "command.execute.before"(
            input: CommandInput,
            permit?: WorkPermit,
          ) {
            const contribution = composed.commands[input.command];
            if (!contribution) return;
            await contribution.handle(input, permit);
            throw COMMAND_HANDLED;
          },
        }
      : {}),
  };
}
