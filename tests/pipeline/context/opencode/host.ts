import { createOpenCodeAdapter } from "../../../../src/adapters/opencode/adapter.js";
import { history } from "../../../../src/adapters/opencode/history.js";
import type { OpenCodeMessage } from "../../../../src/adapters/opencode/types.js";
import type { ContextPruningConfig } from "../../../../src/core/config-types.js";
import { contextPruningTransformHandler } from "../../../../src/core/context/pipeline.js";
import { computeSpanHash } from "../../../../src/core/context/spanhash.js";
import {
  allocateBlockId,
  type Block,
  type SessionState,
} from "../../../../src/core/context/state.js";
import type { HistoryFetcher } from "../../../../src/core/ports/history.js";
import type { ToolHost } from "../../../../src/core/ports/tool-host.js";
import { createCompressTool } from "../../../../src/tools/compress.js";
import { createDecompressTool } from "../../../../src/tools/decompress.js";
import { callFor, permitFor } from "../../../testkits/context-runtime.js";
import type { PipelineSandbox } from "../sandbox.js";
import type {
  CompressionPlan,
  PipelineHost,
  ToolRoundAction,
} from "../types.js";
import { captureView } from "./capture.js";

function ordinalOfMessageId(
  messages: OpenCodeMessage[],
  messageId: string,
): number {
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.id === messageId) return i;
  }
  return -1;
}

function locateTarget(
  messages: OpenCodeMessage[],
  callID: string,
): { ordinal: number; regionIndex: number } | null {
  for (let ordinal = 0; ordinal < messages.length; ordinal++) {
    const message = messages[ordinal];
    if (!message) continue;
    if (message.role === "tool") {
      for (
        let regionIndex = 0;
        regionIndex < message.content.length;
        regionIndex++
      ) {
        const part = message.content[regionIndex];
        if (part?.type === "tool-result" && part.id === callID) {
          return { ordinal, regionIndex };
        }
      }
      continue;
    }
    if (message.role === "assistant") {
      let regionIndex = 0;
      for (const part of message.content) {
        if (part.type === "tool-result" && part.id === callID) {
          return { ordinal, regionIndex };
        }
        regionIndex += 1;
      }
    }
  }
  for (let ordinal = 0; ordinal < messages.length; ordinal++) {
    const message = messages[ordinal];
    if (message?.role !== "assistant") continue;
    let regionIndex = 0;
    for (const part of message.content) {
      if (part.type === "tool-call" && part.id === callID) {
        return { ordinal, regionIndex };
      }
      regionIndex += 1;
    }
  }
  return null;
}

function resolveMarkTarget(
  messages: OpenCodeMessage[],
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

function landPlan(
  state: SessionState,
  messages: OpenCodeMessage[],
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

async function runTool(
  sandbox: PipelineSandbox,
  action: ToolRoundAction,
  sessionID: string,
  config: ContextPruningConfig,
  messages: OpenCodeMessage[],
  notifications: string[],
): Promise<{ result: string | null; error: string | null }> {
  const call = callFor(sessionID, { permit: permitFor(sessionID) });
  const toolHost: ToolHost = {
    async notify(_sid, text) {
      notifications.push(text);
    },
    toast() {},
  };
  const fetchHistory: HistoryFetcher = async () => history(messages);
  switch (action.kind) {
    case "compress-tool": {
      const tool = createCompressTool(
        toolHost,
        config,
        sandbox.runtime,
        fetchHistory,
      );
      const { text } = await tool.execute({ ranges: action.ranges }, call);
      return { result: text, error: null };
    }
    case "decompress-tool": {
      const tool = createDecompressTool(
        toolHost,
        config,
        sandbox.runtime,
        fetchHistory,
      );
      const { text } = await tool.execute({ blockId: action.blockId }, call);
      return { result: text, error: null };
    }
    case "compress-tool-raw": {
      const tool = createCompressTool(
        toolHost,
        config,
        sandbox.runtime,
        fetchHistory,
      );
      const { text } = await tool.execute(action.args, call);
      return { result: text, error: null };
    }
    case "decompress-tool-raw": {
      const tool = createDecompressTool(
        toolHost,
        config,
        sandbox.runtime,
        fetchHistory,
      );
      const { text } = await tool.execute(action.args, call);
      return { result: text, error: null };
    }
  }
}

export function createOpenCodePipelineHost(
  sandbox: PipelineSandbox,
): PipelineHost<OpenCodeMessage> {
  const adapter = createOpenCodeAdapter();
  return {
    get runtime() {
      return sandbox.runtime;
    },
    restart: () => sandbox.restart(),
    async runTransform(sessionID, messages, config, hasCompressTool, notify) {
      const pruned = (await contextPruningTransformHandler(
        sandbox.runtime,
        permitFor(sessionID),
        adapter,
        messages,
        config,
        notify,
        hasCompressTool,
      )) as OpenCodeMessage[];
      if (pruned !== messages) {
        messages.splice(0, messages.length, ...pruned);
      }
    },
    runTool: (action, sessionID, config, messages, notifications) =>
      runTool(sandbox, action, sessionID, config, messages, notifications),
    resolveMarkTarget,
    landPlan,
    captureView,
  };
}
