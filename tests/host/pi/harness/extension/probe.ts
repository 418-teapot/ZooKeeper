import { randomUUID } from "node:crypto";
import type {
  AgentEndEvent,
  AgentSettledEvent,
  AgentStartEvent,
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionCommandContext,
  SessionShutdownEvent,
  SessionStartEvent,
  ToolCallEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { HANG_ESCAPE_MS, REQUIRED_TOOLS } from "../constants.js";
import {
  MODEL_ID,
  PROVIDER_API,
  PROVIDER_ID,
  PROVIDER_MODELS,
  streamSimple,
} from "./deterministic.js";
import { excerpt, loadId, record, sessionIdOf } from "./trace.js";

let parentSessionID: string | undefined;

let childSessionID: string | undefined;

let subagentActive = false;

function observeSession(sessionID: string | undefined): void {
  if (sessionID === undefined || !subagentActive) return;
  if (parentSessionID !== undefined && sessionID === parentSessionID) return;
  if (childSessionID === undefined) childSessionID = sessionID;
}

export function probe(pi: ExtensionAPI): void {
  const runtime = randomUUID();
  const rec = (event: string, data: Record<string, unknown> = {}): void =>
    record(event, { runtime, ...data });
  rec("factory", {
    node: process.version,
    cwd: process.cwd(),
    loadId: loadId(),
  });

  pi.registerProvider(PROVIDER_ID, {
    name: "E2E Deterministic",
    baseUrl: "http://127.0.0.1:9/e2e",
    api: PROVIDER_API,
    apiKey: "e2e-dummy",
    models: PROVIDER_MODELS,
    streamSimple: (model, context, options) =>
      streamSimple(model, context, options, rec),
  });
  rec("provider_registered", {
    provider: PROVIDER_ID,
    api: PROVIDER_API,
    model: MODEL_ID,
  });

  pi.registerCommand("e2e-reload", {
    description: "E2E probe: perform a real pi runtime reload",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      rec("reload_requested", { sessionID: sessionIdOf(ctx) });
      await ctx.reload();
    },
  });

  pi.registerTool({
    name: "e2e-hang",
    label: "e2e-hang",
    description: "E2E probe: hold the run open until it is aborted",
    parameters: { type: "object", properties: {} },
    execute: async (toolCallId, _params, signal, _onUpdate, ctx) => {
      const sessionID = sessionIdOf(ctx);
      rec("e2e_hang_started", { sessionID, toolCallId, child: subagentActive });
      await new Promise<void>((resolve) => {
        const settle = (): void => {
          clearTimeout(escapeTimer);
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = (): void => {
          rec("e2e_hang_aborted", {
            sessionID,
            toolCallId,
            child: subagentActive,
          });
          settle();
        };
        const escapeTimer = setTimeout(() => {
          rec("e2e_hang_escape", {
            sessionID,
            toolCallId,
            child: subagentActive,
          });
          settle();
        }, HANG_ESCAPE_MS);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted === true) onAbort();
      });
      return {
        content: [{ type: "text" as const, text: "E2E-HANG: settled" }],
        details: {},
      };
    },
  });
  rec("hang_tool_registered", { escapeMs: HANG_ESCAPE_MS });

  pi.on("session_start", (event: SessionStartEvent, ctx) => {
    const sessionID = sessionIdOf(ctx);
    const tools = pi
      .getAllTools()
      .map((tool) => tool.name)
      .sort();
    const duplicates = tools.filter(
      (name, index) => tools.indexOf(name) !== index,
    );
    observeSession(sessionID);
    rec("session_start", {
      sessionID,
      reason: event.reason,
      parentSession: ctx.sessionManager?.getHeader?.()?.parentSession ?? null,
      toolCount: tools.length,
      trackedTools: tools.filter((name) =>
        (REQUIRED_TOOLS as readonly string[]).includes(name),
      ),
      duplicateTools: duplicates,
      child: subagentActive,
    });
  });

  pi.on("session_shutdown", (event: SessionShutdownEvent, ctx) => {
    rec("session_shutdown", {
      sessionID: sessionIdOf(ctx) ?? childSessionID ?? null,
      reason: event.reason,
      child: subagentActive,
    });
  });

  pi.on("before_agent_start", (event: BeforeAgentStartEvent, ctx) => {
    const sessionID = sessionIdOf(ctx);
    observeSession(sessionID);
    const toolNames = pi
      .getAllTools()
      .map((tool) => tool.name)
      .sort();
    const activeToolNames = pi.getActiveTools().slice().sort();
    rec("before_agent_start", {
      sessionID,
      messageType: event.messageType,
      prompt: excerpt(
        event.messageType === "user" ? event.prompt : undefined,
        160,
      ),
      systemPrompt: excerpt(event.systemPrompt, 240),
      child: subagentActive,
      toolNames,
      activeToolNames,
    });
  });

  pi.on("tool_call", (event: ToolCallEvent, ctx) => {
    const input = event.input as Record<string, unknown>;
    rec("tool_call", {
      sessionID: sessionIdOf(ctx),
      tool: event.toolName,
      toolCallId: event.toolCallId,
      op: typeof input.op === "string" ? input.op : null,
      agent: typeof input.agent === "string" ? input.agent : null,
      child: subagentActive,
    });
    if (event.toolName === "subagent" && !subagentActive) {
      subagentActive = true;
      parentSessionID = sessionIdOf(ctx);
      childSessionID = undefined;
    }
  });

  pi.on("tool_result", (event: ToolResultEvent, ctx) => {
    const text = event.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
    const input = event.input as Record<string, unknown>;
    const fields: Record<string, unknown> = {
      sessionID: sessionIdOf(ctx),
      tool: event.toolName,
      toolCallId: event.toolCallId,
      isError: event.isError,
      op: typeof input.op === "string" ? input.op : null,
      text: excerpt(text, 600),
      child: subagentActive,
    };
    if (event.toolName === "subagent") {
      fields.parentSessionID = parentSessionID ?? null;
      fields.childSessionID = childSessionID ?? null;
      subagentActive = false;
    }
    rec("tool_result", fields);
  });

  pi.on("agent_start", (_event: AgentStartEvent, ctx) => {
    const sessionID = sessionIdOf(ctx);
    observeSession(sessionID);
    rec("agent_start", { sessionID, child: subagentActive });
  });

  pi.on("agent_end", (_event: AgentEndEvent, ctx) => {
    const sessionID = sessionIdOf(ctx);
    observeSession(sessionID);
    rec("agent_end", { sessionID, child: subagentActive });
  });

  pi.on("agent_settled", (event: AgentSettledEvent, ctx) => {
    const sessionID = sessionIdOf(ctx);
    observeSession(sessionID);
    rec("agent_settled", {
      sessionID,
      aborted: event.aborted === true,
      child: subagentActive,
    });
  });

  rec("probe_registered", { requiredTools: [...REQUIRED_TOOLS] });
}
