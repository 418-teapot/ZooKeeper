import type {
  HostMessage,
  Invocation,
  Projection,
  RegionKind,
  Role,
  TextRegion,
  TokenUsage,
} from "../../src/core/context/lens.js";
import { project } from "../../src/core/context/lens.js";
import {
  computeSpanHash,
  contentFingerprint,
} from "../../src/core/context/spanhash.js";
import type {
  Block,
  Mark,
  SessionState,
} from "../../src/core/context/state.js";

export interface MakeMsgOptions {
  hidden?: boolean;
  usage?: TokenUsage;
}

export interface MakeToolMsgOptions extends MakeMsgOptions {
  status?: string;
}

export interface ToolCallSpec {
  name: string;
  input: string;
  output: string;
  status?: string;
  outputRef?: { ordinal: number; regionIndex?: number };
}

export interface MakeAssistantMsgOptions extends MakeMsgOptions {
  text?: string;
  thinking?: string;
  toolCalls?: ToolCallSpec[];
}

const regionText = new WeakMap<TextRegion, string>();

class MemoryRegion implements TextRegion {
  constructor(
    readonly kind: RegionKind,
    text: string,
  ) {
    regionText.set(this, text);
  }

  get(): string {
    return regionText.get(this) ?? "";
  }
}

interface PendingInvocation {
  name: string;
  status?: string;
  inputIndex: number;
  outputIndex?: number;
  outputRef?: { ordinal: number; regionIndex?: number };
}

const pendingInvocations = new WeakMap<HostMessage, PendingInvocation[]>();

function recordInvocation(
  message: HostMessage,
  pending: PendingInvocation,
): void {
  const list = pendingInvocations.get(message);
  if (list) {
    list.push(pending);
  } else {
    pendingInvocations.set(message, [pending]);
  }
}

export function projectMessages(
  messages: HostMessage[],
  extra: Invocation[] = [],
): Projection {
  const invocations: Invocation[] = [...extra];
  messages.forEach((message, ordinal) => {
    for (const pending of pendingInvocations.get(message) ?? []) {
      const invocation: Invocation = {
        name: pending.name,
        ...(pending.status !== undefined ? { status: pending.status } : {}),
        input: { ordinal, regionIndex: pending.inputIndex },
      };
      if (pending.outputRef !== undefined) {
        invocation.output = {
          ordinal: pending.outputRef.ordinal,
          regionIndex: pending.outputRef.regionIndex ?? 0,
        };
      } else if (pending.outputIndex !== undefined) {
        invocation.output = { ordinal, regionIndex: pending.outputIndex };
      }
      invocations.push(invocation);
    }
  });
  return project(messages, invocations);
}

export function setRegionText(
  msg: HostMessage | undefined,
  regionIndex: number,
  text: string,
): void {
  const region = msg?.regions?.[regionIndex];
  if (!region) return;
  regionText.set(region, text);
}

export function makeMsg(
  role: Role,
  texts: string[],
  options?: MakeMsgOptions,
): HostMessage {
  return {
    role,
    hidden: options?.hidden ?? false,
    regions: texts.map((text) => new MemoryRegion("content", text)),
    usage: options?.usage,
  };
}

export function makeToolMsg(
  name: string,
  input: string,
  output: string,
  options?: MakeToolMsgOptions,
): HostMessage {
  const message: HostMessage = {
    role: "assistant",
    hidden: options?.hidden ?? false,
    regions: [
      new MemoryRegion("tool-input", input),
      new MemoryRegion("tool-output", output),
    ],
    usage: options?.usage,
  };
  recordInvocation(message, {
    name,
    status: options?.status ?? "completed",
    inputIndex: 0,
    outputIndex: 1,
  });
  return message;
}

export function makeAssistantMsg(
  options: MakeAssistantMsgOptions = {},
): HostMessage {
  const regions: TextRegion[] = [];
  if (options.text !== undefined) {
    regions.push(new MemoryRegion("content", options.text));
  }
  if (options.thinking !== undefined) {
    regions.push(new MemoryRegion("thinking", options.thinking));
  }
  const message: HostMessage = {
    role: "assistant",
    hidden: options.hidden ?? false,
    regions,
    usage: options.usage,
  };
  for (const call of options.toolCalls ?? []) {
    const inputIndex = regions.length;
    regions.push(new MemoryRegion("tool-input", call.input));
    if (call.outputRef === undefined) {
      regions.push(new MemoryRegion("tool-output", call.output));
      recordInvocation(message, {
        name: call.name,
        status: call.status ?? "completed",
        inputIndex,
        outputIndex: inputIndex + 1,
      });
    } else {
      recordInvocation(message, {
        name: call.name,
        status: call.status ?? "completed",
        inputIndex,
        outputRef: call.outputRef,
      });
    }
  }
  return message;
}

export function makeToolResultMsg(output: string): HostMessage {
  return {
    role: "toolResult",
    hidden: false,
    regions: [new MemoryRegion("tool-output", output)],
  };
}

export function makeState(lastAnchor?: number): SessionState {
  const state: SessionState = { blocks: new Map(), marks: new Map() };
  if (lastAnchor !== undefined) {
    state.nudges = { lastNudgeTokens: lastAnchor };
  }
  return state;
}

export function makeTranscript(count: number): HostMessage[] {
  const msgs: HostMessage[] = [];
  for (let i = 0; i < count; i++) {
    msgs.push(
      i % 2 === 0
        ? makeMsg("user", [`prompt ${i}`])
        : makeAssistantMsg({ text: `reply ${i}` }),
    );
  }
  return msgs;
}

export function makeMark(overrides: Partial<Mark> = {}): Mark {
  const content = overrides.content ?? "tool output";
  return {
    anchorOrdinal: 0,
    content,
    contentHash: contentFingerprint(content),
    contentTokens: 50,
    effective: false,
    markedAt: 2000,
    ...overrides,
  };
}

export function makeBlock(
  history: HostMessage[],
  start: number,
  end: number,
  overrides: Partial<Block> = {},
): Block {
  return {
    start,
    end,
    summary: `summary [${start}, ${end})`,
    spanHash: computeSpanHash(projectMessages(history), start, end),
    status: "active",
    compressedTokens: 100,
    summaryTokens: 10,
    createdAt: 1000,
    ...overrides,
  };
}

export interface LensCallSpec {
  tool: string;
  input: Record<string, unknown> | string | null;
  output: string;
  status?: string;
}

function lensInputText(input: LensCallSpec["input"]): string {
  if (input == null) return "";
  if (typeof input === "string") return input;
  return JSON.stringify(input);
}

export function lensMsg(calls: LensCallSpec[]): HostMessage {
  return makeAssistantMsg({
    toolCalls: calls.map((call) => ({
      name: call.tool,
      input: lensInputText(call.input),
      output: call.output,
      status: call.status,
    })),
  });
}
