import type { ComposedResult } from "../../core/compose.js";
import type { WorkPermit } from "../../core/lifecycle/index.js";
import {
  collectToolDefinitionChanges,
  createToolDefinitionView,
  runToolDefinitionContributions,
} from "../../core/tool-definition.js";
import type {
  ToolContribution,
  ToolDefinitionContribution,
} from "../../core/unit.js";
import { log } from "../../utils/logger.js";
import type {
  ExtensionAPI,
  PiCommandContext,
  PiEventHandlers,
} from "./types.js";

/** Applies tool definition contributions and returns the updated tools. */
export async function applyToolDefinitionContributions(
  tools: Record<string, ToolContribution>,
  contributions: ToolDefinitionContribution[],
): Promise<Record<string, ToolContribution>> {
  if (contributions.length === 0) return tools;

  const enriched: Record<string, ToolContribution> = {};
  for (const [key, tool] of Object.entries(tools)) {
    const view = createToolDefinitionView(
      tool.name,
      tool.description,
      tool.args,
    );
    await runToolDefinitionContributions(view, contributions);
    const changes = collectToolDefinitionChanges(
      view,
      tool.description,
      tool.args,
    );

    const argsChanged = Object.keys(changes.args).length > 0;
    let args = tool.args;
    if (argsChanged) {
      const originalArgs = tool.args ?? {};
      const nextArgs: Record<string, unknown> = {};
      for (const [argName, schema] of Object.entries(originalArgs)) {
        nextArgs[argName] =
          argName in changes.args
            ? {
                ...(schema as Record<string, unknown>),
                description: changes.args[argName],
              }
            : schema;
      }
      args = nextArgs;
    }

    const { description } = changes;
    if (!argsChanged && description === undefined) {
      enriched[key] = tool;
    } else {
      enriched[key] = {
        ...tool,
        ...(description !== undefined ? { description } : {}),
        ...(argsChanged ? { args } : {}),
      };
    }
  }
  return enriched;
}

interface PiCommandRegistration {
  name: string;
  description: string;
  replacesSession: boolean;
  handler(
    args: string,
    ctx: PiCommandContext,
    permit?: WorkPermit,
  ): Promise<void>;
}

const MESSAGE_COMMANDS: ReadonlySet<string> = new Set(["view"]);

// pi persists prompt and tool declarations as system messages; hide them.
function sessionMessages(ctx: PiCommandContext): unknown[] | undefined {
  const projection = ctx?.sessionManager?.buildSessionProjection?.();
  if (projection === undefined) return undefined;
  return projection.messages.filter(
    (message) => (message as { role?: unknown } | null)?.role !== "system",
  );
}

/** Builds the pi command registrations of composed commands. */
export function buildPiCommandRegistrationPlan(
  commands: ComposedResult["commands"],
): PiCommandRegistration[] {
  return Object.values(commands).map((contribution) => ({
    name: contribution.name,
    description: contribution.description,
    replacesSession: contribution.replacesSession === true,
    handler: async (args, ctx, permit) => {
      const sessionID = ctx?.sessionManager?.getSessionId() ?? "";
      const messages = MESSAGE_COMMANDS.has(contribution.name)
        ? sessionMessages(ctx)
        : undefined;
      await contribution.handle(
        {
          command: contribution.name,
          sessionID,
          arguments: args,
          ...(messages === undefined ? {} : { messages }),
        },
        permit,
      );
    },
  }));
}

const PI_RESIDENT_EVENT_KEYS = [
  "session_start",
  "session_shutdown",
  "before_agent_start",
  "resources_discover",
  "tool_result",
  "context",
  "message_end",
  "session_tree",
] as const;

const PI_SETTLE_EVENT_KEYS = [
  "agent_end",
  "agent_before_settle",
  "agent_settled",
  "ui_prompt_start",
  "ui_prompt_end",
] as const;

const PI_GATE_EVENT_KEYS = ["tool_call"] as const;

type PiEventKey =
  | (typeof PI_RESIDENT_EVENT_KEYS)[number]
  | (typeof PI_GATE_EVENT_KEYS)[number]
  | (typeof PI_SETTLE_EVENT_KEYS)[number];

type PiEventHandler = (...args: never[]) => unknown;

const RESIDENT_HANDLERS: Record<
  (typeof PI_RESIDENT_EVENT_KEYS)[number],
  (handlers: PiEventHandlers) => PiEventHandler
> = {
  session_start: (handlers) => handlers.sessionStart,
  session_shutdown: (handlers) => handlers.sessionShutdown,
  before_agent_start: (handlers) => handlers.beforeAgentStart,
  resources_discover: (handlers) => handlers.resourcesDiscover,
  tool_result: (handlers) => handlers.toolResult,
  context: (handlers) => handlers.contextHandler,
  message_end: (handlers) => handlers.messageEnd,
  session_tree: (handlers) => handlers.sessionTree,
};

const SETTLE_HANDLERS: Record<
  (typeof PI_SETTLE_EVENT_KEYS)[number],
  (handlers: PiEventHandlers) => PiEventHandler
> = {
  agent_end: (handlers) => handlers.agentEnd,
  agent_before_settle: (handlers) => handlers.beforeSettle,
  agent_settled: (handlers) => handlers.agentSettled,
  ui_prompt_start: (handlers) => handlers.uiPromptStart,
  ui_prompt_end: (handlers) => handlers.uiPromptEnd,
};

const GATE_HANDLERS: Record<
  (typeof PI_GATE_EVENT_KEYS)[number],
  (handlers: PiEventHandlers) => PiEventHandler
> = {
  tool_call: (handlers) => handlers.toolCall,
};

/** Subscribes the enabled pi events; disabled features register nothing. */
export function registerPiHandlers(
  pi: ExtensionAPI,
  handlers: PiEventHandlers,
): void {
  const on = (event: PiEventKey, handler: PiEventHandler): void => {
    (pi.on as unknown as (event: string, handler: PiEventHandler) => void)(
      event,
      handler,
    );
  };
  for (const event of PI_RESIDENT_EVENT_KEYS) {
    on(event, RESIDENT_HANDLERS[event](handlers));
  }
  if (handlers.hasGateHandlers) {
    log.info({
      hook: "subagent-tool",
      event: "events_registered",
      events: [...PI_GATE_EVENT_KEYS],
    });
    for (const event of PI_GATE_EVENT_KEYS) {
      on(event, GATE_HANDLERS[event](handlers));
    }
  } else {
    log.info({
      hook: "subagent-tool",
      event: "events_skipped",
      reason: "feature-disabled",
    });
  }
  if (!handlers.hasSettledHandlers) {
    log.info({
      hook: "loop",
      event: "events_skipped",
      reason: "feature-disabled",
    });
    return;
  }
  log.info({
    hook: "loop",
    event: "events_registered",
    events: [...PI_SETTLE_EVENT_KEYS],
  });
  for (const event of PI_SETTLE_EVENT_KEYS) {
    on(event, SETTLE_HANDLERS[event](handlers));
  }
}
