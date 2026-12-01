import type {
  HostMessage,
  Invocation,
  Projection,
  TextRegion,
} from "../../core/context/lens.js";
import { project } from "../../core/context/lens.js";
import { serializeMeasuredValue } from "../../core/context/measure.js";
import { createWritableRegion } from "../../core/context/writable-regions.js";
import { log } from "../../utils/logger.js";
import { projectMessageText } from "./run-facts.js";
import type {
  PiAgentMessage,
  PiAssistantMessage,
  PiBranchSummaryMessage,
  PiCompactionSummaryMessage,
  PiContentPart,
  PiCustomMessage,
  PiTextPart,
  PiThinkingPart,
  PiToolCallPart,
  PiToolResultMessage,
  PiUserMessage,
} from "./types.js";

interface LinkedResult {
  ordinal: number;
  isError: boolean;
}

const reportedRoles = new Set<string>();

function warnUnknownRole(value: unknown): void {
  const role =
    value !== null && typeof value === "object"
      ? String((value as { role?: unknown }).role)
      : typeof value;
  if (reportedRoles.has(role)) {
    return;
  }
  reportedRoles.add(role);
  log.warn({ hook: "pi-history", event: "unknown_role", role });
}

function buildResultIndex(
  messages: PiAgentMessage[],
): Map<string, LinkedResult> {
  const index = new Map<string, LinkedResult>();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role === "toolResult") {
      index.set(message.toolCallId, { ordinal: i, isError: message.isError });
    }
  }
  return index;
}

function statusOf(isError: boolean): string {
  return isError ? "error" : "completed";
}

function writeArguments(block: PiToolCallPart, text: string): void {
  // pi replays toolCall arguments as an object, so keep the object shape.
  const wasObject =
    block.arguments != null && typeof block.arguments === "object";
  if (!wasObject) {
    block.arguments = { input: text };
    return;
  }
  try {
    block.arguments = JSON.parse(text) as Record<string, unknown>;
  } catch {
    block.arguments = { pruned: text };
  }
}

function asBlocks<T>(content: unknown): T[] {
  return Array.isArray(content) ? (content as T[]) : [];
}

type PiAssistantBlock = PiTextPart | PiThinkingPart | PiToolCallPart;

function userMessageRegions(
  message: PiUserMessage | PiCustomMessage,
): TextRegion[] {
  const regions: TextRegion[] = [];
  const content = message.content;
  if (typeof content === "string") {
    if (content.length > 0) {
      regions.push(
        createWritableRegion(
          "content",
          () => content,
          (text) => {
            message.content = text;
          },
          "text",
        ),
      );
    }
    return regions;
  }

  const parts = asBlocks<PiContentPart>(content);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part?.type === "text") {
      regions.push(
        createWritableRegion(
          "content",
          () => part.text,
          (text) => {
            part.text = text;
          },
          "text",
        ),
      );
    } else {
      regions.push(
        createWritableRegion(
          "content",
          () => "",
          (text) => {
            parts[i] = { type: "text", text };
          },
          "image",
        ),
      );
    }
  }
  return regions;
}

function assistantMessageRegions(
  message: PiAssistantMessage,
  resultIndex: Map<string, LinkedResult>,
  ordinal: number,
  invocations: Invocation[],
): TextRegion[] {
  const regions: TextRegion[] = [];
  const content = asBlocks<PiAssistantBlock>(message.content);
  for (const block of content) {
    if (block.type === "text") {
      regions.push(
        createWritableRegion(
          "content",
          () => block.text,
          (text) => {
            block.text = text;
          },
          "text",
        ),
      );
    } else if (block.type === "thinking") {
      regions.push(
        createWritableRegion(
          "thinking",
          () => block.thinking,
          (text) => {
            block.thinking = text;
          },
          "thinking",
        ),
      );
    } else {
      const input: Invocation["input"] = {
        ordinal,
        regionIndex: regions.length,
      };
      const result = resultIndex.get(block.id);
      invocations.push({
        name: block.name,
        input,
        ...(result
          ? {
              status: statusOf(result.isError),
              output: { ordinal: result.ordinal, regionIndex: 0 },
            }
          : {}),
      });
      regions.push(
        createWritableRegion(
          "tool-input",
          () => serializeMeasuredValue(block.arguments),
          (text) => {
            writeArguments(block, text);
          },
          "tool",
        ),
      );
    }
  }
  return regions;
}

function summaryMessageRegions(
  message: PiCompactionSummaryMessage | PiBranchSummaryMessage,
): TextRegion[] {
  if (typeof message.summary !== "string" || message.summary.length === 0) {
    return [];
  }
  return [
    createWritableRegion(
      "content",
      () => message.summary,
      (text) => {
        message.summary = text;
      },
      "summary",
    ),
  ];
}

function toolResultMessageRegions(message: PiToolResultMessage): TextRegion[] {
  const content = asBlocks<PiContentPart>(message.content);
  let textIndex = -1;
  for (let i = 0; i < content.length; i++) {
    if (content[i].type === "text") {
      textIndex = i;
      break;
    }
  }

  return [
    createWritableRegion(
      "tool-output",
      () => projectMessageText(content),
      (text) => {
        if (textIndex >= 0) {
          (content[textIndex] as PiTextPart).text = text;
        } else {
          content.length = 0;
          content.push({ type: "text", text });
        }
      },
      "tool",
    ),
  ];
}

function hiddenEmptyProjection(value: unknown): HostMessage {
  warnUnknownRole(value);
  return { role: "unknown", hidden: true, regions: [] };
}

function unknownMessageProjection(message: never): HostMessage {
  const value = message as { role?: unknown } | null | undefined;
  const role =
    value !== null && typeof value === "object" ? value.role : undefined;
  if (typeof role !== "string") return hiddenEmptyProjection(value);
  warnUnknownRole(value);
  return { role, hidden: false, regions: [] };
}

function toHostMessage(
  message: PiAgentMessage,
  resultIndex: Map<string, LinkedResult>,
  ordinal: number,
  invocations: Invocation[],
): HostMessage {
  let regions: TextRegion[];
  let compaction = false;
  if (message === null || message === undefined) {
    return hiddenEmptyProjection(message);
  } else if (message.role === "user") {
    regions = userMessageRegions(message);
  } else if (message.role === "assistant") {
    regions = assistantMessageRegions(
      message,
      resultIndex,
      ordinal,
      invocations,
    );
  } else if (message.role === "toolResult") {
    regions = toolResultMessageRegions(message);
  } else if (message.role === "compactionSummary") {
    regions = summaryMessageRegions(message);
    compaction = true;
  } else if (message.role === "branchSummary") {
    regions = summaryMessageRegions(message);
  } else if (message.role === "custom") {
    regions = userMessageRegions(message);
  } else if (message.role === "bashExecution") {
    regions = [];
  } else {
    return unknownMessageProjection(message);
  }

  return {
    role: message.role,
    hidden: false,
    regions,
    usage: message.role === "assistant" ? message.usage : undefined,
    ...(compaction ? { compaction: true } : {}),
  };
}

/** Projects pi messages into the core history projection. */
export function history(messages: PiAgentMessage[]): Projection {
  const resultIndex = buildResultIndex(messages);
  const invocations: Invocation[] = [];
  const mapped = messages.map((message, ordinal) =>
    toHostMessage(message, resultIndex, ordinal, invocations),
  );
  return project(mapped, invocations);
}
