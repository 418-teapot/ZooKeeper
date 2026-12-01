import type {
  HostMessage,
  Invocation,
  Projection,
  TextRegion,
  TokenUsage,
} from "../../core/context/lens.js";
import { project } from "../../core/context/lens.js";
import { serializeMeasuredValue } from "../../core/context/measure.js";
import { createWritableRegion } from "../../core/context/writable-regions.js";
import type { ContextMessageEntry, ContextTokenInfo } from "./types.js";

interface V1ToolPart {
  type: string;
  text?: string;
  tool?: string;
  state?: {
    input?: unknown;
    output?: unknown;
    status?: string;
  };
}

function mapUsage(tokens?: ContextTokenInfo): TokenUsage | undefined {
  if (!tokens) return undefined;
  return {
    input: tokens.input,
    output: tokens.output,
    reasoning: tokens.reasoning,
    cacheRead: tokens.cache?.read,
    cacheWrite: tokens.cache?.write,
  };
}

function writeInputBack(
  state: NonNullable<V1ToolPart["state"]>,
  text: string,
): void {
  const wasObject = state.input != null && typeof state.input === "object";
  if (!wasObject) {
    state.input = text;
    return;
  }
  try {
    state.input = JSON.parse(text) as unknown;
  } catch {
    state.input = { pruned: text };
  }
}

function isHidden(entry: ContextMessageEntry): boolean {
  const info = entry.info as unknown as Record<string, unknown> | undefined;
  if (info?.ignored) return true;
  const parts = entry.parts;
  if (!parts || parts.length === 0) return false;
  return parts.every(
    (part) => part != null && (part as { ignored?: boolean }).ignored === true,
  );
}

function toHostMessage(
  entry: ContextMessageEntry,
  ordinal: number,
  invocations: Invocation[],
): HostMessage {
  const regions: TextRegion[] = [];

  for (const part of entry.parts ?? []) {
    if (!part) continue;
    const toolPart = part as V1ToolPart;

    if (toolPart.type === "tool" && toolPart.state) {
      const inputIndex = regions.length;
      regions.push(
        createWritableRegion(
          "tool-input",
          () => serializeMeasuredValue(toolPart.state?.input),
          (text) => {
            const state = toolPart.state;
            if (state) writeInputBack(state, text);
          },
          "tool",
        ),
        createWritableRegion(
          "tool-output",
          () => serializeMeasuredValue(toolPart.state?.output),
          (text) => {
            const state = toolPart.state;
            if (state) state.output = text;
          },
          "tool",
        ),
      );
      invocations.push({
        name: toolPart.tool ?? "",
        ...(toolPart.state.status !== undefined
          ? { status: toolPart.state.status }
          : {}),
        input: { ordinal, regionIndex: inputIndex },
        output: { ordinal, regionIndex: inputIndex + 1 },
      });
      continue;
    }

    if (typeof toolPart.text !== "string") continue;
    regions.push(
      createWritableRegion(
        toolPart.type === "reasoning" ? "thinking" : "content",
        () => toolPart.text ?? "",
        (text) => {
          toolPart.text = text;
        },
        toolPart.type === "text"
          ? "text"
          : toolPart.type === "reasoning"
            ? "reasoning"
            : "other",
      ),
    );
  }

  return {
    role: entry.info?.role ?? "user",
    hidden: isHidden(entry),
    regions,
    usage: mapUsage(entry.info?.tokens),
    ...(entry.info?.summary === true ? { compaction: true } : {}),
  };
}

/** Projects OpenCode entries for the lens; absent input yields empty view. */
export function history(
  entries: ContextMessageEntry[] | null | undefined,
): Projection {
  if (!entries) return project([], []);
  const invocations: Invocation[] = [];
  const mapped = entries.map((entry, ordinal) =>
    entry
      ? toHostMessage(entry, ordinal, invocations)
      : { role: "user", hidden: true, regions: [] },
  );
  return project(mapped, invocations);
}
