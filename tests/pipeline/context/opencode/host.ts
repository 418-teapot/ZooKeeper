import { createV1Adapter } from "../../../../src/adapters/opencode/adapter.js";
import { history } from "../../../../src/adapters/opencode/history.js";
import {
  createV1HistoryFetcher,
  createV1ToolHost,
} from "../../../../src/adapters/opencode/tool-host.js";
import type {
  ContextMessageEntry,
  SessionClient,
} from "../../../../src/adapters/opencode/types.js";
import type { ContextPruningConfig } from "../../../../src/core/config-types.js";
import { contextPruningTransformHandler } from "../../../../src/core/context/pipeline.js";
import { computeSpanHash } from "../../../../src/core/context/spanhash.js";
import {
  allocateBlockId,
  type Block,
  type SessionState,
} from "../../../../src/core/context/state.js";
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

function makeClient(
  messages: ContextMessageEntry[],
  notifications: string[],
): SessionClient {
  return {
    session: {
      messages: async () => ({ data: messages }),
      get: async (_input: { path: { id: string } }) => ({
        agent: "dolphin",
      }),
      prompt: async (input: {
        path: { id: string };
        body: {
          parts?: Array<{ type: string; text?: string }>;
        };
      }) => {
        const text = input.body.parts?.[0]?.text ?? "";
        notifications.push(text);
      },
    },
  } as unknown as SessionClient;
}

function ordinalOfMessageId(
  messages: ContextMessageEntry[],
  messageId: string,
): number {
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].info.id === messageId) return i;
  }
  return -1;
}

function resolveMarkTarget(
  messages: ContextMessageEntry[],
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
  messages: ContextMessageEntry[],
  callID: string,
): { ordinal: number; regionIndex: number } | null {
  for (let ordinal = 0; ordinal < messages.length; ordinal++) {
    const parts = messages[ordinal].parts ?? [];
    let regionIndex = 0;
    for (const part of parts) {
      const p = part as unknown as Record<string, unknown>;
      if (p.type === "tool" && p.state) {
        const isMatch =
          (p.callID as string | undefined) === callID ||
          (p.callId as string | undefined) === callID;
        if (isMatch) {
          return { ordinal, regionIndex: regionIndex + 1 };
        }
        regionIndex += 2;
      } else if (typeof p.text === "string") {
        regionIndex += 1;
      }
    }
  }
  return null;
}

function landPlan(
  state: SessionState,
  messages: ContextMessageEntry[],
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
  messages: ContextMessageEntry[],
  notifications: string[],
): Promise<{ result: string | null; error: string | null }> {
  const client = makeClient(messages, notifications);
  const call = callFor(sessionID, { permit: permitFor(sessionID) });
  const toolHost = createV1ToolHost(client, () => undefined);
  const fetchHistory = createV1HistoryFetcher(client);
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

export function createV1PipelineHost(
  sandbox: PipelineSandbox,
): PipelineHost<ContextMessageEntry> {
  const adapter = createV1Adapter();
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
      )) as ContextMessageEntry[];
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
