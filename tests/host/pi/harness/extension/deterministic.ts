import {
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type TextContent,
  type ToolCall,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai/compat";
import {
  ALPHA_PHASE,
  ALPHA_TASKS,
  CHILD_REPLY,
  CHILD_TAG,
  CONTEXT_ANCHOR_PROMPT,
  CONTEXT_BLOCK_TITLE,
  CONTEXT_COMPRESS_PROMPT,
  CONTEXT_DECOMPRESS_PROMPT,
  CONTEXT_FILL_PROMPT,
  CONTEXT_SUMMARY_BODY,
  CONTEXT_TARGET_PROMPT,
  CONTEXT_TARGET_REPLY_CHARS,
  CONTEXT_TARGET_TAGS,
  HANG_CHILD_TAG,
  MARKERS,
  NEST_LEVEL2_TAG,
  NESTED_CHILD_TAG,
  VIEW_TAGS,
} from "../constants.js";
import { excerpt, record } from "./trace.js";

export const PROVIDER_ID = "e2e";

export const PROVIDER_API = "e2e-opaque";

export const MODEL_ID = "deterministic";

export const PROVIDER_MODELS = [
  {
    type: "chat" as const,
    id: MODEL_ID,
    name: MODEL_ID,
    api: PROVIDER_API,
    reasoning: false,
    input: ["text"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 8192,
  },
];

const CHILD_TAG_PATTERN = /E2E-CHILD[:\s]+([\w.-]+)/;

const CHILD_PROMPT = [
  `**SUMMARY:** E2E-CHILD ${CHILD_TAG} 只回复一条确认文本，不调用任何工具。`,
  "**CONTEXT:** 这是 ZooKeeper pi 端到端套件的一次真实子会话运行，用于验证子会话的扩展发现与 SDK 生命周期桥。" +
    "子会话使用进程内确定性 provider，不需要读取文件、执行命令或访问网络；除回复文本外不要产生任何动作。父会话只等待这条确认文本。",
  `**ACCEPTANCE:** 回复中包含 "${CHILD_REPLY}"，且不发起任何工具调用。`,
].join("\n\n");

const BEAVER_NESTED_PROMPT = [
  `**SUMMARY:** ${NEST_LEVEL2_TAG} 嵌套场景的第二层，委派 spider 回一条确认文本。`,
  "**CONTEXT:** 这是 ZooKeeper pi 端到端套件的一次真实嵌套委派：主会话委派 beaver，beaver 在自己的子会话里委派 spider。" +
    "每一层都使用进程内确定性 provider，不需要读取文件、执行命令或访问网络。",
  "**ACCEPTANCE:** 只发起一次 spider 委派，收到结果后回复文本。",
].join("\n\n");

const SPIDER_NESTED_PROMPT = [
  `**SUMMARY:** E2E-CHILD ${NESTED_CHILD_TAG} 只回复一条确认文本，不调用任何工具。`,
  "**CONTEXT:** 这是 ZooKeeper pi 端到端套件的第二层子会话，用于验证嵌套委派的工具权限继承。" +
    "子会话使用进程内确定性 provider，不需要读取文件、执行命令或访问网络。",
  `**ACCEPTANCE:** 回复中包含 "CHILD-OK:${NESTED_CHILD_TAG}"，且不发起任何工具调用。`,
].join("\n\n");

const HANG_CHILD_PROMPT = [
  `**SUMMARY:** ${HANG_CHILD_TAG} 调用 e2e-hang 并一直等到运行被中止。`,
  "**CONTEXT:** 这是 ZooKeeper pi 端到端套件的一次真实子会话运行，用于验证子 agent 运行超时的协作取消。" +
    "子会话使用进程内确定性 provider，不需要读取文件、执行命令或访问网络；父会话只等待这次运行结束。",
  `**ACCEPTANCE:** 先调用一次 e2e-hang；该调用返回后若仍有模型 turn，则只回复一条文本。`,
].join("\n\n");

type Decision =
  | { kind: "tool"; name: string; argumentValue: Record<string, unknown> }
  | { kind: "text"; text: string };

const TODO_STEPS: Decision[] = [
  {
    kind: "tool",
    name: "todo",
    argumentValue: {
      op: "init",
      list: [{ phase: ALPHA_PHASE, tasks: ALPHA_TASKS }],
    },
  },
  ...ALPHA_TASKS.map(
    (task): Decision => ({
      kind: "tool",
      name: "todo",
      argumentValue: { op: "done", task },
    }),
  ),
  {
    kind: "tool",
    name: "todo",
    argumentValue: { op: "view" },
  },
];

function textOf(content: Message["content"] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

export interface ViewMessage {
  role: string;
  text: string;
  ref: string | null;
  header: string | null;
  tags: string[];
}

const LINE_REF_PATTERN = /^\[m(\d+)\] /;

const BLOCK_LABEL_PATTERN = /\[Block b\d+ · \d+ 条\][^\n]*/;

export function analyzeView(messages: readonly Message[]): ViewMessage[] {
  return messages.map((message) => {
    const text = textOf(message.content);
    const ref = LINE_REF_PATTERN.exec(text);
    const header = BLOCK_LABEL_PATTERN.exec(text);
    return {
      role: message.role,
      text,
      ref: ref === null ? null : `m${ref[1]}`,
      header: header === null ? null : header[0],
      tags: VIEW_TAGS.filter((tag) => text.includes(tag)),
    };
  });
}

function requestToolNames(messages: readonly Message[]): string[] {
  const names: string[] = [];
  for (const message of messages) {
    const delta = message as {
      toolsAdded?: Array<{ name?: unknown }>;
      toolsRemoved?: Array<{ name?: unknown }>;
    };
    for (const tool of delta.toolsRemoved ?? []) {
      const index = names.indexOf(String(tool.name));
      if (index >= 0) names.splice(index, 1);
    }
    for (const tool of delta.toolsAdded ?? []) {
      if (typeof tool.name === "string" && !names.includes(tool.name)) {
        names.push(tool.name);
      }
    }
  }
  return names;
}

function traceView(message: ViewMessage, index: number) {
  return {
    i: index,
    role: message.role,
    text: excerpt(message.text, 60),
    ...(message.ref === null ? {} : { ref: message.ref }),
    ...(message.header === null ? {} : { header: message.header }),
    ...(message.tags.length === 0 ? {} : { tags: message.tags }),
  };
}

function lastTagged(view: readonly ViewMessage[], tag: string): number {
  for (let index = view.length - 1; index >= 0; index -= 1) {
    if (view[index]?.tags.includes(tag)) return index;
  }
  return -1;
}

function targetRange(
  view: readonly ViewMessage[],
): { fromRef: string; toRef: string } | null {
  const first = lastTagged(view, CONTEXT_TARGET_TAGS[0]);
  const second = lastTagged(view, CONTEXT_TARGET_TAGS[1]);
  if (first < 0 || first !== second) return null;
  const ref = view[first]?.ref ?? null;
  return ref === null ? null : { fromRef: ref, toRef: ref };
}

function targetWorkReply(): string {
  const head = `${CONTEXT_TARGET_TAGS.join(" ")}: `;
  const unit = "目标工作回复内容。";
  let text = head;
  while (text.length < CONTEXT_TARGET_REPLY_CHARS) text += unit;
  return text.slice(0, Math.max(CONTEXT_TARGET_REPLY_CHARS, head.length));
}

function visibleBlockId(view: readonly ViewMessage[]): string | null {
  for (const message of view) {
    const id = message.header === null ? null : /b(\d+)/.exec(message.header);
    if (id !== null) return `b${id[1]}`;
  }
  return null;
}

export function decide(view: readonly ViewMessage[]): Decision {
  let lastUser = -1;
  for (let index = view.length - 1; index >= 0; index -= 1) {
    if (view[index]?.role === "user") {
      lastUser = index;
      break;
    }
  }
  if (lastUser < 0) return { kind: "text", text: "NO-USER-MESSAGE" };

  const userText = view[lastUser]?.text ?? "";
  const results = view
    .slice(lastUser + 1)
    .filter((message) => message.role === "toolResult");
  const lastResultText = results[results.length - 1]?.text ?? "";

  const childTag = CHILD_TAG_PATTERN.exec(userText);
  if (userText.includes(HANG_CHILD_TAG)) {
    if (results.length === 0) {
      return { kind: "tool", name: "e2e-hang", argumentValue: {} };
    }
    return { kind: "text", text: `HANG-CHILD-DONE:${lastResultText}` };
  }

  if (childTag !== null) {
    return { kind: "text", text: `CHILD-OK:${childTag[1]}` };
  }

  if (userText.includes("E2E-TODO")) {
    const step = TODO_STEPS[results.length];
    if (step !== undefined) return step;
    return { kind: "text", text: `VIEW:${lastResultText}` };
  }

  if (userText.includes("E2E-VIEW")) {
    if (results.length === 0) {
      return { kind: "tool", name: "todo", argumentValue: { op: "view" } };
    }
    return { kind: "text", text: `VIEW:${lastResultText}` };
  }

  if (userText.includes(NEST_LEVEL2_TAG)) {
    if (results.length === 0) {
      return {
        kind: "tool",
        name: "subagent",
        argumentValue: {
          agent: "spider",
          description: "e2e nested run",
          prompt: SPIDER_NESTED_PROMPT,
        },
      };
    }
    return { kind: "text", text: `NEST-L2:${lastResultText}` };
  }

  if (userText.includes(MARKERS.nested)) {
    if (results.length === 0) {
      return {
        kind: "tool",
        name: "subagent",
        argumentValue: {
          agent: "beaver",
          description: "e2e nested run",
          prompt: BEAVER_NESTED_PROMPT,
        },
      };
    }
    return { kind: "text", text: `NESTED:${lastResultText}` };
  }

  if (userText.includes(MARKERS.subagentTimeout)) {
    if (results.length === 0) {
      return {
        kind: "tool",
        name: "subagent",
        argumentValue: {
          agent: "lynx",
          description: "e2e timeout run",
          prompt: HANG_CHILD_PROMPT,
        },
      };
    }
    return { kind: "text", text: `TIMEOUT:${lastResultText}` };
  }

  if (userText.includes("E2E-SUBAGENT")) {
    if (results.length === 0) {
      return {
        kind: "tool",
        name: "subagent",
        argumentValue: {
          agent: "lynx",
          description: "e2e child run",
          prompt: CHILD_PROMPT,
        },
      };
    }
    return { kind: "text", text: `SUBAGENT:${lastResultText}` };
  }

  if (userText.includes(CONTEXT_COMPRESS_PROMPT)) {
    if (results.length === 0) {
      const range = targetRange(view);
      if (range === null) {
        return { kind: "text", text: "COMPRESS-NO-VISIBLE-TARGET" };
      }
      return {
        kind: "tool",
        name: "compress",
        argumentValue: {
          ranges: [
            {
              ...range,
              title: CONTEXT_BLOCK_TITLE,
              summary: CONTEXT_SUMMARY_BODY,
            },
          ],
        },
      };
    }
    return { kind: "text", text: `COMPRESS-ACK:${lastResultText}` };
  }

  if (userText.includes(CONTEXT_DECOMPRESS_PROMPT)) {
    if (results.length === 0) {
      const blockId = visibleBlockId(view);
      if (blockId === null) {
        return { kind: "text", text: "DECOMPRESS-NO-VISIBLE-BLOCK" };
      }
      return { kind: "tool", name: "decompress", argumentValue: { blockId } };
    }
    return { kind: "text", text: `DECOMPRESS-ACK:${lastResultText}` };
  }

  if (userText.includes(CONTEXT_ANCHOR_PROMPT)) {
    return { kind: "text", text: "ANCHOR-ACK" };
  }

  if (userText.includes(CONTEXT_TARGET_PROMPT)) {
    return { kind: "text", text: targetWorkReply() };
  }

  if (userText.includes(CONTEXT_FILL_PROMPT)) {
    const turn = /E2E-CTX-FILL[:\s]+(\d+)/.exec(userText);
    return { kind: "text", text: `FILL-ACK:${turn?.[1] ?? "?"}` };
  }

  return { kind: "text", text: `ECHO:${excerpt(userText, 120)}` };
}

function zeroUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function streamSimple(
  model: Model<string>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
  rec: (event: string, data?: Record<string, unknown>) => void = record,
): AssistantMessageEventStream {
  const messages = context.messages;
  const view = analyzeView(messages);
  const decision = decide(view);
  rec("provider_call", {
    model: `${model.provider}/${model.id}`,
    api: model.api,
    decision: decision.kind === "tool" ? `tool:${decision.name}` : "text",
    requestMessages: messages.length,
    tools: requestToolNames(messages),
    view: view.map(traceView),
  });

  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: zeroUsage(),
    stopReason: "pending",
    timestamp: Date.now(),
  };
  const snapshot = (): AssistantMessage => ({
    ...message,
    content: message.content.map((block) => ({ ...block })),
  });

  if (options?.signal?.aborted === true) {
    stream.push({
      type: "error",
      reason: "aborted",
      error: {
        ...snapshot(),
        stopReason: "aborted",
        errorMessage: "aborted before start",
      },
    });
    return stream;
  }

  stream.push({ type: "start", partial: snapshot() });

  if (decision.kind === "tool") {
    const callId = `e2e-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const pending: ToolCall = {
      type: "toolCall",
      id: callId,
      name: decision.name,
      arguments: {},
    };
    const call: ToolCall = {
      type: "toolCall",
      id: callId,
      name: decision.name,
      arguments: decision.argumentValue as ToolCall["arguments"],
    };
    message.content.push(pending);
    stream.push({
      type: "toolcall_start",
      contentIndex: 0,
      partial: snapshot(),
    });
    message.content[0] = call;
    stream.push({
      type: "toolcall_end",
      contentIndex: 0,
      toolCall: call,
      partial: snapshot(),
    });
    const finalMessage: AssistantMessage = {
      ...snapshot(),
      stopReason: "toolUse",
    };
    stream.push({ type: "done", reason: "toolUse", message: finalMessage });
    stream.end(finalMessage);
    return stream;
  }

  const block: TextContent = { type: "text", text: "" };
  message.content.push(block);
  stream.push({ type: "text_start", contentIndex: 0, partial: snapshot() });
  block.text = decision.text;
  stream.push({
    type: "text_delta",
    contentIndex: 0,
    delta: decision.text,
    partial: snapshot(),
  });
  stream.push({
    type: "text_end",
    contentIndex: 0,
    content: decision.text,
    partial: snapshot(),
  });
  const finalMessage: AssistantMessage = {
    ...snapshot(),
    stopReason: "stop",
  };
  stream.push({ type: "done", reason: "stop", message: finalMessage });
  stream.end(finalMessage);
  return stream;
}
