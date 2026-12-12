import type { Registration } from "@opencode/plugin/promise/registration";
import type {
  SessionDomain,
  SessionRequestMessage,
} from "@opencode/plugin/promise/session";
import type { ToolDomain, ToolHooks } from "@opencode/plugin/promise/tool";
import * as Tool from "@opencode/plugin/promise/tool";
import { type ComposedResult, runIsolated } from "../../core/compose.js";
import type { AgentModeMap } from "../../core/config-types.js";
import type { ContextRuntime } from "../../core/context/runtime.js";
import { isRecord } from "../../core/records.js";
import type { SessionAgentRegistry } from "../../core/session/agent.js";
import type {
  AfterExecInput,
  AfterExecOutput,
  TextCompleteOutput,
  TransformOutput,
} from "../../core/unit.js";
import { log } from "../../utils/logger.js";
import type { SessionWorkRunner } from "./lifecycle-wiring.js";
import {
  type OpenCodeMetadataUsage,
  type OpenCodeSessionClient,
  readMessageUsage,
} from "./types.js";

/** Minimal model entry shape read from `ctx.model.list()`. */
export interface OpenCodeModelEntry {
  readonly id: string;
  readonly modelID?: string;
  readonly providerID: string;
  readonly limit?: {
    readonly context?: number;
  };
}

/** Per-session assistant token usage cache shared between events and context hooks. */
export interface OpenCodeTokenCache {
  get(sessionID: string, messageID: string): OpenCodeMetadataUsage | undefined;
  set(sessionID: string, messageID: string, usage: OpenCodeMetadataUsage): void;
  isHydrated(sessionID: string): boolean;
  markHydrated(sessionID: string): void;
  clearSession(sessionID: string): void;
}

/** Creates an in-memory per-session assistant token usage cache. */
export function createOpenCodeTokenCache(): OpenCodeTokenCache {
  const bySession = new Map<string, Map<string, OpenCodeMetadataUsage>>();
  const hydrated = new Set<string>();

  return {
    get(sessionID, messageID) {
      return bySession.get(sessionID)?.get(messageID);
    },
    set(sessionID, messageID, usage) {
      let messages = bySession.get(sessionID);
      if (!messages) {
        messages = new Map();
        bySession.set(sessionID, messages);
      }
      messages.set(messageID, usage);
    },
    isHydrated(sessionID) {
      return hydrated.has(sessionID);
    },
    markHydrated(sessionID) {
      hydrated.add(sessionID);
    },
    clearSession(sessionID) {
      bySession.delete(sessionID);
      hydrated.delete(sessionID);
    },
  };
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/** Extracts normalized token usage from a host step event or persisted assistant message. */
export function parseTokenUsage(
  raw: unknown,
): OpenCodeMetadataUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const input = readFiniteNumber(raw.input);
  const output = readFiniteNumber(raw.output);
  const reasoning = readFiniteNumber(raw.reasoning);
  const cacheObj = isRecord(raw.cache) ? raw.cache : undefined;
  const cacheRead =
    readFiniteNumber(cacheObj?.read) ?? readFiniteNumber(raw.cacheRead);
  const cacheWrite =
    readFiniteNumber(cacheObj?.write) ?? readFiniteNumber(raw.cacheWrite);
  if (
    input === undefined &&
    output === undefined &&
    reasoning === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined;
  }
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(cacheRead !== undefined || cacheWrite !== undefined
      ? { cache: { read: cacheRead ?? 0, write: cacheWrite ?? 0 } }
      : {}),
  };
}

/** Runtime hook endpoints exposed by the OpenCode V2 plugin context. */
export interface OpenCodeHookContext {
  readonly model: {
    readonly list: () => Promise<
      | { readonly data?: ReadonlyArray<OpenCodeModelEntry> }
      | ReadonlyArray<OpenCodeModelEntry>
    >;
  };
  readonly session: Pick<SessionDomain, "hook"> & {
    readonly context?: NonNullable<OpenCodeSessionClient["session"]>["context"];
  };
  readonly tool: Pick<ToolDomain, "hook">;
}

/** Dependencies required to register OpenCode V2 runtime hooks. */
export interface OpenCodeHookDeps {
  readonly composed: ComposedResult;
  readonly agentModes: AgentModeMap;
  readonly contextRuntime: ContextRuntime;
  readonly runSession: SessionWorkRunner;
  readonly sessionAgents?: SessionAgentRegistry;
  readonly tokenCache?: OpenCodeTokenCache;
  readonly resolveCallerAgent?: (
    sessionID: string,
  ) => Promise<string | undefined>;
}

function modelCacheKey(providerID: string, modelID: string): string {
  return `${providerID}\0${modelID}`;
}

function createModelLimitLookup(modelApi: OpenCodeHookContext["model"]) {
  const cache = new Map<string, number>();

  return async function resolveContextLimit(
    providerID: string,
    modelID: string,
  ): Promise<number | undefined> {
    const key = modelCacheKey(providerID, modelID);
    const cached = cache.get(key);
    if (cached !== undefined) return cached;

    try {
      const response = await modelApi.list();
      const models = Array.isArray(response)
        ? response
        : (response as { data?: ReadonlyArray<OpenCodeModelEntry> })?.data;
      if (!Array.isArray(models)) return undefined;

      for (const model of models) {
        const contextLimit = model.limit?.context;
        if (typeof contextLimit !== "number" || contextLimit <= 0) continue;
        cache.set(modelCacheKey(model.providerID, model.id), contextLimit);
        if (model.modelID !== undefined && model.modelID !== model.id) {
          cache.set(
            modelCacheKey(model.providerID, model.modelID),
            contextLimit,
          );
        }
      }
      return cache.get(key);
    } catch (err) {
      log.warn({
        hook: "plugin",
        event: "model_list_failed",
        providerID,
        modelID,
        error: String(err),
      });
      return undefined;
    }
  };
}

async function cleanAssistantReplies(
  composed: ComposedResult,
  sessionID: string,
  messages: SessionRequestMessage[],
): Promise<void> {
  if (composed.textComplete.length === 0) return;

  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    const messageID =
      typeof (msg as { id?: unknown }).id === "string"
        ? ((msg as { id?: string }).id ?? "")
        : "";

    for (let partIndex = 0; partIndex < msg.content.length; partIndex++) {
      const part = msg.content[partIndex] as
        | { type?: unknown; text?: unknown }
        | undefined;
      if (part?.type !== "text" || typeof part.text !== "string") {
        continue;
      }
      const output: TextCompleteOutput = { text: part.text };
      await runIsolated(
        composed.textComplete,
        (handler) =>
          handler.handle(
            {
              sessionID,
              messageID,
              partID: String(partIndex),
            },
            output,
          ),
        { sessionID },
      );
      if (output.text !== part.text) {
        part.text = output.text;
      }
    }
  }
}

function readCompletedResultText(
  result: Extract<
    ToolHooks["execute.after"],
    { status: "completed" }
  >["result"],
): string | undefined {
  if (typeof result.content === "string") return result.content;
  if (Array.isArray(result.content)) {
    const texts: string[] = [];
    for (const item of result.content) {
      if (
        item &&
        typeof item === "object" &&
        item.type === "text" &&
        typeof item.text === "string"
      ) {
        texts.push(item.text);
      }
    }
    if (texts.length > 0) return texts.join("\n");
  }
  if (typeof result.output === "string") return result.output;
  return undefined;
}

function writeCompletedResultText(
  result: Extract<
    ToolHooks["execute.after"],
    { status: "completed" }
  >["result"],
  text: string,
): Extract<ToolHooks["execute.after"], { status: "completed" }>["result"] {
  if (Array.isArray(result.content)) {
    const nonText = result.content.filter(
      (item) =>
        item &&
        typeof item === "object" &&
        (item as { type?: unknown }).type !== "text",
    );
    return {
      ...result,
      content: [{ type: "text", text }, ...nonText],
    };
  }
  return { ...result, content: text };
}

function readMessageID(msg: SessionRequestMessage): string | undefined {
  const id = (msg as { id?: unknown }).id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

async function attachAssistantUsage(
  fetchContext:
    | NonNullable<OpenCodeHookContext["session"]["context"]>
    | undefined,
  tokenCache: OpenCodeTokenCache,
  sessionID: string,
  messages: SessionRequestMessage[],
): Promise<SessionRequestMessage[]> {
  let hasCandidates = false;
  let hasMiss = false;

  for (const msg of messages) {
    if (msg.role !== "assistant" || readMessageUsage(msg) !== undefined) {
      continue;
    }
    const id = readMessageID(msg);
    if (!id) continue;
    hasCandidates = true;
    if (tokenCache.get(sessionID, id) === undefined) {
      hasMiss = true;
      break;
    }
  }

  if (!hasCandidates) return messages;

  if (
    hasMiss &&
    !tokenCache.isHydrated(sessionID) &&
    typeof fetchContext === "function"
  ) {
    try {
      const raw = await fetchContext({ sessionID });
      const items = Array.isArray(raw)
        ? raw
        : isRecord(raw) && Array.isArray(raw.data)
          ? raw.data
          : undefined;
      if (items !== undefined) {
        tokenCache.markHydrated(sessionID);
        for (const item of items) {
          if (
            !isRecord(item) ||
            item.type !== "assistant" ||
            typeof item.id !== "string" ||
            item.id.length === 0
          ) {
            continue;
          }
          const usage = parseTokenUsage(item.tokens);
          if (usage !== undefined) {
            tokenCache.set(sessionID, item.id, usage);
          }
        }
      }
    } catch {
      // Ignore context fetch errors so the context hook proceeds unobstructed.
    }
  }

  let enriched: SessionRequestMessage[] | undefined;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.role !== "assistant" || readMessageUsage(msg) !== undefined) {
      continue;
    }
    const id = readMessageID(msg);
    if (!id) continue;
    const usage = tokenCache.get(sessionID, id);
    if (usage === undefined) continue;
    enriched ??= [...messages];
    enriched[i] = {
      ...msg,
      metadata: { ...msg.metadata, __zooUsage: usage },
    };
  }
  return enriched ?? messages;
}

function registerContextHook(
  ctx: OpenCodeHookContext,
  deps: OpenCodeHookDeps,
): Promise<Registration> {
  const { composed, agentModes, contextRuntime, runSession, sessionAgents } =
    deps;
  const tokenCache = deps.tokenCache ?? createOpenCodeTokenCache();
  const resolveContextLimit = createModelLimitLookup(ctx.model);

  return ctx.session.hook("context", async (event) => {
    if (event.agent) {
      sessionAgents?.bind(event.sessionID, event.agent);
    }

    await runSession.runSession(event.sessionID, async (permit) => {
      if (event.model?.providerID && event.model?.id) {
        const limit = await resolveContextLimit(
          event.model.providerID,
          event.model.id,
        );
        if (limit !== undefined) {
          contextRuntime.setModelLimit(permit, limit, event.model.id);
        }
      }

      if (agentModes[event.agent] !== "primary" && event.tools) {
        delete event.tools.compress;
        delete event.tools.decompress;
      }

      await cleanAssistantReplies(composed, event.sessionID, event.messages);

      if (composed.transform.length > 0) {
        const transformMessages = await attachAssistantUsage(
          ctx.session.context,
          tokenCache,
          event.sessionID,
          event.messages,
        );
        const output: TransformOutput = { messages: transformMessages };
        await runIsolated(
          composed.transform,
          (handler) => handler.handle(output, event.sessionID, permit),
          { sessionID: event.sessionID },
        );
        if (
          Array.isArray(output.messages) &&
          output.messages !== event.messages
        ) {
          event.messages.splice(
            0,
            event.messages.length,
            ...(output.messages as SessionRequestMessage[]),
          );
        }
      }
    });
  });
}

function registerBeforeExecuteHook(
  ctx: OpenCodeHookContext,
  deps: OpenCodeHookDeps,
): Promise<Registration> {
  const { composed, resolveCallerAgent, sessionAgents } = deps;
  const gate = composed.gate;

  return ctx.tool.hook("execute.before", async (event) => {
    if (event.agent) {
      sessionAgents?.bind(event.sessionID, event.agent);
    }
    if (gate === null || event.tool !== "subagent") return;

    const caller =
      event.agent ||
      (composed.gateNeedsCaller && resolveCallerAgent !== undefined
        ? await resolveCallerAgent(event.sessionID)
        : undefined);
    const target =
      isRecord(event.input) && typeof event.input.agent === "string"
        ? event.input.agent
        : undefined;
    const prompt =
      isRecord(event.input) && typeof event.input.prompt === "string"
        ? event.input.prompt
        : undefined;

    const refusal = gate({ caller, target, prompt });
    if (refusal !== null) {
      log.warn({
        hook: "delegation",
        event: "gate_blocked",
        sessionId: event.sessionID,
        callId: event.id,
        caller: caller ?? null,
        target: target ?? null,
        judge: refusal.judge,
        reason: refusal.reason,
        ...(refusal.cause !== undefined ? { cause: refusal.cause } : {}),
      });
      throw new Tool.Error({ message: refusal.reason });
    }
  });
}

function registerAfterExecuteHook(
  ctx: OpenCodeHookContext,
  deps: OpenCodeHookDeps,
): Promise<Registration> {
  const { composed, sessionAgents } = deps;

  return ctx.tool.hook("execute.after", async (event) => {
    if (event.agent) {
      sessionAgents?.bind(event.sessionID, event.agent);
    }

    const afterInput: AfterExecInput = {
      tool: event.tool,
      sessionID: event.sessionID,
      callID: event.id,
      ...(isRecord(event.input) ? { args: event.input } : {}),
    };

    if (event.status === "completed") {
      const initialOutput = readCompletedResultText(event.result);
      const afterOutput: AfterExecOutput = {
        ...(initialOutput !== undefined ? { output: initialOutput } : {}),
      };
      await runIsolated(
        composed.afterExec,
        (handler) => handler.handle(afterInput, afterOutput),
        { sessionID: event.sessionID, callId: event.id },
      );
      if (
        afterOutput.output !== undefined &&
        afterOutput.output !== initialOutput
      ) {
        event.result = writeCompletedResultText(
          event.result,
          afterOutput.output,
        );
      }
      return;
    }

    const initialOutput = event.error.message;
    const afterOutput: AfterExecOutput = { output: initialOutput };
    await runIsolated(
      composed.afterExec,
      (handler) => handler.handle(afterInput, afterOutput),
      { sessionID: event.sessionID, callId: event.id },
    );
    if (
      afterOutput.output !== undefined &&
      afterOutput.output !== initialOutput
    ) {
      event.error = new Tool.Error({
        message: afterOutput.output,
        ...(event.error.error !== undefined
          ? { error: event.error.error }
          : {}),
        ...(event.error.metadata !== undefined
          ? { metadata: event.error.metadata }
          : {}),
      });
    }
  });
}

/** Registers OpenCode V2 session/tool hooks and returns their registrations. */
export async function registerHooks(
  ctx: OpenCodeHookContext,
  deps: OpenCodeHookDeps,
): Promise<Registration[]> {
  const registrations: Registration[] = [];
  registrations.push(await registerContextHook(ctx, deps));

  if (deps.composed.gate !== null) {
    registrations.push(await registerBeforeExecuteHook(ctx, deps));
  }
  if (deps.composed.afterExec.length > 0) {
    registrations.push(await registerAfterExecuteHook(ctx, deps));
  }

  return registrations;
}
