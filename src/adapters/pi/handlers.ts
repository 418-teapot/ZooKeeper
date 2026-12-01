import type { ComposedResult } from "../../core/compose.js";
import { runIsolated, runIsolatedSync } from "../../core/compose.js";
import type { ContextRuntime } from "../../core/context/runtime.js";
import type { CleanupReport, WorkPermit } from "../../core/lifecycle/index.js";
import { commitSettle, type StopCause } from "../../core/loop/index.js";
import type { SkillPermissionMap } from "../../core/permissions/skill-permissions.js";
import { filterAllowedSkills } from "../../core/permissions/skill-permissions.js";
import { applyModelVariant } from "../../core/prompt-variant.js";
import type { RunRegistry } from "../../core/subagent/registry.js";
import type {
  AfterExecInput,
  AfterExecOutput,
  TextCompleteContribution,
  TextCompleteInput,
  TextCompleteOutput,
  TransformOutput,
} from "../../core/unit.js";
import { flushLogs, log } from "../../utils/logger.js";
import type { PiLifecycleOutcome } from "./lifecycle.js";
import { projectMessageText } from "./run-facts.js";
import type { PiSessionServices } from "./services.js";
import type { PiSessionContexts } from "./session-contexts.js";
import {
  boundaryEntries,
  countTurnToolCalls,
  readActivityOutcome,
  resolveContextModelId,
  settledTurnMessages,
} from "./settled-turn.js";
import { type PiHistoryEntry, rebuildSubagentRuns } from "./subagent-scan.js";
import type { PiSessionStartFacts } from "./switch-host.js";
import type { PiToolHostContext } from "./tool-host.js";
import type {
  PiAgentMessage,
  PiBoundaryResult,
  PiContextEvent,
  PiContextHandlerContext,
  PiContextResult,
  PiEventHandlers,
  PiImagePart,
  PiMessageEndContext,
  PiMessageEndEvent,
  PiMessageEndResult,
  PiToolResultContext,
  PiToolResultEvent,
  PiToolResultResult,
} from "./types.js";

function capturePiModelLimit(
  runtime: ContextRuntime,
  permit: WorkPermit | undefined,
  model: unknown,
): void {
  if (permit === undefined) return;
  if (!model || typeof model !== "object") return;
  const ctxModel = model as { id?: unknown; contextWindow?: unknown };
  const contextWindow = ctxModel.contextWindow;
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow)) {
    return;
  }
  const modelId = typeof ctxModel.id === "string" ? ctxModel.id : "unknown";
  runtime.setModelLimit(permit, contextWindow, modelId);
}

type DeltaMode = "append" | "rewrite";

interface DeltaResult {
  mode: DeltaMode;
  text: string;
}

function computeDelta(finalText: string, originalText: string): DeltaResult {
  if (
    finalText.length > originalText.length &&
    finalText.startsWith(originalText)
  ) {
    return { mode: "append", text: finalText.slice(originalText.length) };
  }
  return { mode: "rewrite", text: finalText };
}

/** Builds the tool result handler; contributions may rewrite the output. */
export function buildPiToolResultHandler(
  afterExec: ComposedResult["afterExec"],
): (
  event: PiToolResultEvent,
  ctx: PiToolResultContext,
) => Promise<PiToolResultResult | undefined> {
  return async (event, ctx) => {
    const originalParts = event.content ?? [];
    const originalText = projectMessageText(originalParts);
    const sessionID = ctx?.sessionManager?.getSessionId() ?? "";

    const input: AfterExecInput = {
      tool: event.toolName,
      sessionID,
      callID: event.toolCallId,
      args: event.input,
    };
    const output: AfterExecOutput = { output: originalText };

    await runIsolated(
      afterExec,
      (contribution) => contribution.handle(input, output),
      { sessionID, callId: input.callID },
    );

    const finalText = output.output;
    if (finalText === undefined) {
      return undefined;
    }
    const hasImage = originalParts.some((part) => part.type === "image");
    if (finalText === "" && !hasImage) {
      return { content: [{ type: "text", text: "(no tool output)" }] };
    }
    if (finalText === originalText) {
      return undefined;
    }
    const delta = computeDelta(finalText, originalText);
    if (delta.mode === "rewrite") {
      return {
        content: [
          { type: "text", text: delta.text },
          ...originalParts.filter(
            (part): part is PiImagePart => part.type === "image",
          ),
        ],
      };
    }
    return {
      content: [...originalParts, { type: "text", text: delta.text }],
    };
  };
}

/** Builds the context handler; contributions may rewrite the messages. */
export function buildPiContextHandler(
  transform: ComposedResult["transform"],
  runtime: ContextRuntime,
): (
  event: PiContextEvent,
  ctx: PiContextHandlerContext,
  sessionID?: string,
  permit?: WorkPermit,
) => Promise<PiContextResult | undefined> {
  return async (event, ctx, explicitSessionID, permit) => {
    const sessionID =
      explicitSessionID ?? ctx?.sessionManager?.getSessionId() ?? "";
    const model =
      ctx && typeof ctx === "object"
        ? (ctx as Record<string, unknown>).model
        : undefined;
    capturePiModelLimit(runtime, permit, model);

    const output: TransformOutput = {
      messages: event.messages,
    };

    await runIsolated(
      transform,
      (contribution) => contribution.handle(output, sessionID, permit),
      { sessionID },
    );

    return {
      messages: output.messages as PiAgentMessage[],
    };
  };
}

/** Builds the message end handler; contributions may rewrite text parts. */
export function buildPiMessageEndHandler(
  textComplete: TextCompleteContribution[],
): (
  event: PiMessageEndEvent,
  ctx: PiMessageEndContext,
) => PiMessageEndResult | undefined {
  return (event, ctx) => {
    const message = event.message;
    if (message.role !== "assistant") {
      return undefined;
    }

    const sessionID = ctx?.sessionManager?.getSessionId() ?? "";

    let changed = false;
    const newContent = message.content.map((part, index) => {
      if (part.type !== "text") {
        return part;
      }

      const input: TextCompleteInput = {
        sessionID,
        messageID: "",
        partID: String(index),
      };
      const output: TextCompleteOutput = { text: part.text };
      runIsolatedSync(
        textComplete,
        (contribution) => contribution.handle(input, output),
        { sessionID, callId: String(index) },
      );

      if (output.text !== part.text) {
        changed = true;
        return { ...part, text: output.text };
      }
      return part;
    });

    if (!changed) {
      return undefined;
    }

    return {
      message: {
        ...message,
        content: newContent,
      },
    };
  };
}

/** Dependencies of the pi event handlers. */
export interface PiEventHandlerDeps {
  sessionContexts: PiSessionContexts;
  composed: ComposedResult;
  contextRuntime: ContextRuntime;
  hasSettledHandlers: boolean;
  skillPermissions: SkillPermissionMap;
  runs: RunRegistry;
  getProfileSkills(): string[];
  collectSkillPaths(names: string[]): string[];
  applyActiveTools(sessionID: string, ctx: unknown): void;
  registerFleetWidget(sessionID: string | undefined): void;
  refreshTodoView(sessionID: string | undefined): void;
  seedTodoView(sessionID: string | undefined): void;
  claimPendingSwitchOps(sessionID: string, facts: PiSessionStartFacts): void;
  drainPendingSwitchOps(sessionID: string, ctx: unknown): void;
  runSession<T>(
    ctx: unknown,
    work: (permit: WorkPermit, session: PiSessionServices) => T | Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined>;
  startSession(event: unknown, ctx?: unknown): Promise<PiLifecycleOutcome>;
  stopExtension(event: unknown): Promise<CleanupReport>;
  invalidateTodo(sessionId: string): void;
  resolveAgent(sessionID: string): string | undefined;
  resolveCallerAgent(sessionID: string): Promise<string | undefined>;
  fixedAgent?: string;
}

function sessionStartFacts(evt: unknown, ctx: unknown): PiSessionStartFacts {
  const reason = (evt as { reason?: unknown } | undefined)?.reason;
  const header = (
    ctx as PiToolHostContext | undefined
  )?.sessionManager?.getHeader?.();
  return {
    reason: typeof reason === "string" ? reason : undefined,
    parentSession: header?.parentSession,
  };
}

/** Creates the pi event handlers; each handler runs inside its session. */
export function createPiEventHandlers(
  deps: PiEventHandlerDeps,
): PiEventHandlers {
  const { sessionContexts } = deps;

  const toolResultHandler = buildPiToolResultHandler(deps.composed.afterExec);
  const contextHandler = buildPiContextHandler(
    deps.composed.transform,
    deps.contextRuntime,
  );
  const messageEndHandler = buildPiMessageEndHandler(
    deps.composed.textComplete,
  );

  return {
    async beforeAgentStart(evt, ctx?) {
      return deps.runSession(ctx, (permit, session) => {
        sessionContexts.bind(permit.sessionID, ctx);
        if (evt.messageType === "user") session.loop?.reset();
        deps.drainPendingSwitchOps(permit.sessionID, ctx);
        deps.applyActiveTools(permit.sessionID, ctx);
        deps.registerFleetWidget(permit.sessionID);
        deps.seedTodoView(permit.sessionID);
        const resolved = deps.resolveAgent(permit.sessionID);
        const agent =
          resolved === undefined
            ? undefined
            : deps.composed.agents.find(
                (candidate) => candidate.name === resolved,
              );
        return {
          systemPrompt:
            agent === undefined
              ? evt.systemPrompt
              : `${applyModelVariant(agent.prompt, resolveContextModelId(ctx), agent.promptVariants)}\n\n${evt.systemPrompt}`,
        };
      });
    },
    async sessionStart(evt?, ctx?) {
      await deps.startSession(evt, ctx);
      await deps.runSession(ctx, (permit, session) => {
        sessionContexts.bind(permit.sessionID, ctx);
        deps.claimPendingSwitchOps(
          permit.sessionID,
          sessionStartFacts(evt, ctx),
        );
        deps.applyActiveTools(permit.sessionID, ctx);
        deps.registerFleetWidget(permit.sessionID);
        deps.refreshTodoView(permit.sessionID);
        if (session.loop !== undefined) session.settle.resetPrompt();
        const sessionManager = (ctx as PiToolHostContext | undefined)
          ?.sessionManager;
        if (typeof sessionManager?.buildContextEntries === "function") {
          try {
            const entries =
              sessionManager.buildContextEntries() as PiHistoryEntry[];
            rebuildSubagentRuns(entries, permit.sessionID, deps.runs);
          } catch (err) {
            log.warn({
              hook: "plugin",
              event: "registry_rebuild_failed",
              sessionId: permit.sessionID,
              error: String(err),
            });
          }
        }
      });
    },
    async resourcesDiscover(_evt?, ctx?) {
      return deps.runSession(ctx, (permit) => {
        sessionContexts.bind(permit.sessionID, ctx);
        const primary = deps.resolveAgent(permit.sessionID);
        const rules =
          primary === undefined ? undefined : deps.skillPermissions[primary];
        const profileSkills = deps.getProfileSkills();
        if (rules === undefined) {
          return { skillPaths: deps.collectSkillPaths(profileSkills) };
        }
        const kept = filterAllowedSkills(profileSkills, rules);
        const dropped = profileSkills.length - kept.length;
        log.info({
          hook: "resources",
          event: "skills_filtered",
          agent: primary,
          kept: kept.length,
          dropped,
        });
        return { skillPaths: deps.collectSkillPaths(kept) };
      });
    },
    async toolResult(event, ctx) {
      return deps.runSession(ctx, async (permit) => {
        sessionContexts.bind(permit.sessionID, ctx);
        const result = await toolResultHandler(event, ctx);
        if (event.toolName === "todo" && !event.isError) {
          deps.refreshTodoView(permit.sessionID);
        }
        return result;
      });
    },
    contextHandler: async (event, ctx) =>
      deps.runSession(ctx, (permit) => {
        sessionContexts.bind(permit.sessionID, ctx);
        return contextHandler(event, ctx, permit.sessionID, permit);
      }),
    messageEnd: async (event, ctx) =>
      deps.runSession(ctx, (permit) => {
        sessionContexts.bind(permit.sessionID, ctx);
        return messageEndHandler(event, ctx);
      }),
    async toolCall(event, ctx?) {
      return deps.runSession(ctx, async (permit) => {
        sessionContexts.bind(permit.sessionID, ctx);
        const gate = deps.composed.gate;
        if (gate === null) return undefined;
        if (event.toolName !== "subagent") return undefined;
        const raw =
          event.input && typeof event.input === "object" ? event.input : {};
        const target = typeof raw.agent === "string" ? raw.agent : undefined;
        const prompt = typeof raw.prompt === "string" ? raw.prompt : undefined;
        const caller = deps.composed.gateNeedsCaller
          ? await deps.resolveCallerAgent(permit.sessionID)
          : undefined;

        const refusal = gate({ caller, target, prompt });
        if (refusal === null) return undefined;
        log.warn({
          hook: "subagent-tool",
          event: "delegation_blocked",
          sessionId: permit.sessionID,
          caller: caller ?? null,
          target: target ?? null,
          judge: refusal.judge,
          reason: refusal.reason,
          ...(refusal.cause !== undefined ? { cause: refusal.cause } : {}),
        });
        return { block: true, reason: refusal.reason };
      });
    },
    async sessionTree(_evt?, ctx?) {
      await deps.runSession(ctx, (permit) => {
        sessionContexts.bind(permit.sessionID, ctx);
        deps.invalidateTodo(permit.sessionID);
        deps.refreshTodoView(permit.sessionID);
        deps.applyActiveTools(permit.sessionID, ctx);
      });
    },
    hasSettledHandlers: deps.hasSettledHandlers,
    hasGateHandlers: deps.composed.gate !== null,
    async sessionShutdown(evt?, _ctx?) {
      const report = await deps.stopExtension(evt);
      for (const failure of report.errors) {
        log.warn({
          hook: "lifecycle",
          event: "cleanup_failed",
          sessionId: failure.sessionID,
          scope: failure.scope,
          service: failure.service,
          error: String(failure.error),
        });
      }
    },
    async agentEnd(evt?, ctx?) {
      if (!deps.hasSettledHandlers) return;
      await deps.runSession(ctx, (permit, session) => {
        sessionContexts.bind(permit.sessionID, ctx);
        const raw = (evt as { messages?: unknown } | undefined)?.messages;
        session.settle.recordRun(Array.isArray(raw) ? raw : []);
      });
    },
    async beforeSettle(evt?, ctx?) {
      if (!deps.hasSettledHandlers) return {};
      let sessionID: string | undefined;
      try {
        const result = await deps.runSession<PiBoundaryResult | null>(
          ctx,
          async (permit, session) => {
            const loop = session.loop;
            if (loop === undefined) return {};
            sessionID = permit.sessionID;
            sessionContexts.bind(permit.sessionID, ctx);
            const outcome = readActivityOutcome(evt);
            const turn = settledTurnMessages(session.settle.lastRun());
            const hadActivity = countTurnToolCalls(turn) > 0;
            const cause: StopCause =
              outcome !== "completed"
                ? "aborted"
                : session.settle.awaitingInput()
                  ? "awaiting-input"
                  : "settled";
            log.debug({
              hook: "loop",
              event: "settle_received",
              sessionId: permit.sessionID,
              cause,
              outcome,
              hadActivity,
            });
            if (deps.fixedAgent !== undefined) {
              log.debug({
                hook: "loop",
                event: "settle_skipped",
                sessionId: permit.sessionID,
                reason: "subagent",
              });
              return {};
            }
            return await commitSettle(
              loop,
              { cause, hadActivity, signal: permit.signal },
              async (wake) => {
                log.info({
                  hook: "loop",
                  event: "wake_injected",
                  sessionId: permit.sessionID,
                  handler: wake.name,
                  used: loop.used(wake.name),
                });
                return {
                  entries: [
                    ...boundaryEntries(evt),
                    {
                      type: "custom_message",
                      customType: "zoo-loop-wake",
                      content: wake.text,
                      display: true,
                    },
                  ],
                  continue: true,
                };
              },
            );
          },
        );
        if (result === undefined) {
          log.debug({
            hook: "loop",
            event: "settle_skipped",
            reason: "no-session",
          });
        }
        return result ?? {};
      } catch (err) {
        log.warn({
          hook: "loop",
          event: "settle_failed",
          sessionId: sessionID,
          error: String(err),
        });
        return {};
      }
    },
    async agentSettled(_evt?, ctx?) {
      await deps.runSession(ctx, (permit) => {
        sessionContexts.bind(permit.sessionID, ctx);
        flushLogs();
      });
    },
    async uiPromptStart(_evt?, ctx?) {
      await deps.runSession(ctx, (permit, session) => {
        sessionContexts.bind(permit.sessionID, ctx);
        session.settle.enterPrompt();
      });
    },
    async uiPromptEnd(_evt?, ctx?) {
      await deps.runSession(ctx, (permit, session) => {
        sessionContexts.bind(permit.sessionID, ctx);
        session.settle.leavePrompt();
      });
    },
  };
}
