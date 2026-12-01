import { createPiAdapter } from "../../../../src/adapters/pi/adapter.js";
import { buildPiContextHandler } from "../../../../src/adapters/pi/handlers.js";
import { history } from "../../../../src/adapters/pi/history.js";
import type { PiSessionContexts } from "../../../../src/adapters/pi/session-contexts.js";
import { createPiSessionContexts } from "../../../../src/adapters/pi/session-contexts.js";
import { createPiToolHost } from "../../../../src/adapters/pi/tool-host.js";
import type { PiAgentMessage } from "../../../../src/adapters/pi/types.js";
import type {
  ContextPruningConfig,
  ModeProfile,
} from "../../../../src/core/config-types.js";
import { computeSpanHash } from "../../../../src/core/context/spanhash.js";
import {
  allocateBlockId,
  type Block,
  type SessionState,
} from "../../../../src/core/context/state.js";
import type { Capabilities } from "../../../../src/core/ports/index.js";
import type { ToolHost } from "../../../../src/core/ports/tool-host.js";
import type { TransformContribution } from "../../../../src/core/unit.js";
import { REGISTRY } from "../../../../src/registry.js";
import { composeForTest } from "../../../../src/testkits/compose.js";
import {
  callFor,
  permitFor,
} from "../../../../src/testkits/context-runtime.js";
import { createCompressTool } from "../../../../src/tools/compress.js";
import { createDecompressTool } from "../../../../src/tools/decompress.js";
import type { PipelineSandbox } from "../sandbox.js";
import type {
  CompressionPlan,
  PipelineHost,
  ToolRoundAction,
} from "../types.js";
import { captureView } from "./capture.js";

function composePruningTransform(
  sandbox: PipelineSandbox,
  config: ContextPruningConfig,
  hasCompressTool: boolean,
  toolHost: ToolHost,
): TransformContribution[] {
  const profile: ModeProfile = {
    name: "pipeline-pi",
    agents: [],
    skills: [],
    hooks: ["context-pruning"],
    tools: hasCompressTool ? ["compress"] : [],
    commands: [],
  };
  const deps: Partial<Capabilities> = {
    limits: {},
    contextConfig: config,
    directory: process.cwd(),
    resolveAgent: () => undefined,
    adapter: createPiAdapter(),
    contextRuntime: sandbox.runtime,
    toolHost,
  };
  const composed = composeForTest(profile, REGISTRY, deps);
  return composed.transform;
}

async function runTransformFor(
  sandbox: PipelineSandbox,
  sessionID: string,
  messages: PiAgentMessage[],
  config: ContextPruningConfig,
  hasCompressTool: boolean,
  notify: (text: string) => void,
): Promise<void> {
  const contexts = makePiSession(sessionID, messages);
  const host = createPiToolHost(contexts, makeAppendEntry(notify));
  const handler = buildPiContextHandler(
    composePruningTransform(sandbox, config, hasCompressTool, host),
    sandbox.runtime,
  );
  const permit = permitFor(sessionID);
  const modelLimit = sandbox.runtime.modelLimit(sessionID);
  const result = await handler(
    { type: "context", messages },
    {
      sessionManager: { getSessionId: () => sessionID },
      ...(modelLimit !== undefined
        ? {
            model: {
              id: modelLimit.modelId,
              contextWindow: modelLimit.context,
            },
          }
        : {}),
    },
    permit.sessionID,
    permit,
  );
  const pruned = result?.messages;
  if (pruned !== undefined && pruned !== messages) {
    messages.splice(0, messages.length, ...(pruned as PiAgentMessage[]));
  }
}

function makePiSession(
  sessionID: string,
  messages: PiAgentMessage[],
): PiSessionContexts {
  const contexts = createPiSessionContexts();
  contexts.bind(sessionID, {
    sessionManager: {
      getSessionId: () => sessionID,
      buildContextEntries: () =>
        messages.map((message) => ({ type: "message", message })),
    },
  });
  return contexts;
}

function makeAppendEntry(
  sink: (text: string) => void,
): (customType: string, data?: unknown) => void {
  return (_customType, data) => {
    const content = (data as { content?: unknown } | undefined)?.content;
    if (typeof content === "string") sink(content);
  };
}

async function runTool(
  sandbox: PipelineSandbox,
  action: ToolRoundAction,
  sessionID: string,
  config: ContextPruningConfig,
  messages: PiAgentMessage[],
  notifications: string[],
): Promise<{ result: string | null; error: string | null }> {
  const contexts = makePiSession(sessionID, messages);
  const host = createPiToolHost(
    contexts,
    makeAppendEntry((text) => notifications.push(text)),
  );
  const call = callFor(sessionID, { permit: permitFor(sessionID) });
  switch (action.kind) {
    case "compress-tool": {
      const tool = createCompressTool(host, config, sandbox.runtime);
      const { text } = await tool.execute({ ranges: action.ranges }, call);
      return { result: text, error: null };
    }
    case "decompress-tool": {
      const tool = createDecompressTool(host, config, sandbox.runtime);
      const { text } = await tool.execute({ blockId: action.blockId }, call);
      return { result: text, error: null };
    }
    case "compress-tool-raw": {
      const tool = createCompressTool(host, config, sandbox.runtime);
      const { text } = await tool.execute(action.args, call);
      return { result: text, error: null };
    }
    case "decompress-tool-raw": {
      const tool = createDecompressTool(host, config, sandbox.runtime);
      const { text } = await tool.execute(action.args, call);
      return { result: text, error: null };
    }
  }
}

function resolveMarkTarget(
  messages: PiAgentMessage[],
  callID: string,
): { ordinal: number; regionIndex: number; text: string } | null {
  const target = locateTarget(messages, callID);
  if (target === null) return null;
  const text =
    history(messages).messages[target.ordinal]?.regions[
      target.regionIndex
    ]?.get();
  if (text === undefined) return null;
  return { ...target, text };
}

function locateTarget(
  messages: PiAgentMessage[],
  callID: string,
): { ordinal: number; regionIndex: number } | null {
  for (let ordinal = 0; ordinal < messages.length; ordinal++) {
    const message = messages[ordinal];
    if (message.role === "toolResult" && message.toolCallId === callID) {
      return { ordinal, regionIndex: 0 };
    }
  }
  for (let ordinal = 0; ordinal < messages.length; ordinal++) {
    const message = messages[ordinal];
    if (message.role !== "assistant") continue;
    for (
      let regionIndex = 0;
      regionIndex < message.content.length;
      regionIndex++
    ) {
      const block = message.content[regionIndex];
      if (block.type === "toolCall" && block.id === callID) {
        return { ordinal, regionIndex };
      }
    }
  }
  return null;
}

function ordinalOfMessageId(
  messages: PiAgentMessage[],
  messageId: string,
): number {
  for (let i = 0; i < messages.length; i++) {
    const record = messages[i] as unknown as Record<string, unknown>;
    if (record.id === messageId) return i;
  }
  return -1;
}

function landPlan(
  state: SessionState,
  messages: PiAgentMessage[],
  plan: CompressionPlan,
): void {
  const startOrdinal = ordinalOfMessageId(messages, plan.messageIds[0] ?? "");
  if (startOrdinal < 0) return;
  let endOrdinal = startOrdinal;
  for (let i = 1; i < plan.messageIds.length; i++) {
    const ord = ordinalOfMessageId(messages, plan.messageIds[i] ?? "");
    if (ord > endOrdinal) endOrdinal = ord;
  }
  const end = endOrdinal + 1;
  let spanHash: string;
  try {
    spanHash = computeSpanHash(history(messages), startOrdinal, end);
  } catch {
    return;
  }
  const id = allocateBlockId(state);
  const block: Block = {
    start: startOrdinal,
    end,
    title: plan.title,
    summary: plan.summary,
    spanHash,
    status: "active",
    compressedTokens: plan.compressedTokens,
    summaryTokens: plan.summaryTokens,
    createdAt: Date.now(),
  };
  state.blocks.set(id, block);
}

export function createPiPipelineHost(
  sandbox: PipelineSandbox,
): PipelineHost<PiAgentMessage> {
  return {
    get runtime() {
      return sandbox.runtime;
    },
    restart: () => sandbox.restart(),
    runTransform: (sessionID, messages, config, hasCompressTool, notify) =>
      runTransformFor(
        sandbox,
        sessionID,
        messages,
        config,
        hasCompressTool,
        notify,
      ),
    runTool: (action, toolSessionID, config, messages, notifications) =>
      runTool(sandbox, action, toolSessionID, config, messages, notifications),
    resolveMarkTarget,
    landPlan,
    captureView,
  };
}
