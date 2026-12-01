import type { ContextMessageEntry } from "../../../../src/adapters/opencode/types.js";
import { isMessageIgnored } from "../../../../src/adapters/opencode/types.js";
import { captureToolInput, captureToolOutput } from "../capture-core.js";
import type { ViewMessageCapture } from "../types.js";

const SENTINEL_PREFIXES = ["zoo-fold-b", "zoo-nudge"];

export function captureMessage(entry: ContextMessageEntry): ViewMessageCapture {
  const info = entry.info as unknown as Record<string, unknown>;
  const capture: ViewMessageCapture = {
    role: entry.info.role,
    toolParts: [],
  };
  if (info.synthetic === true) capture.synthetic = true;
  if (info.summary === true) capture.boundary = true;
  if (isMessageIgnored(entry) || info.ignored === true) capture.ignored = true;

  const sentinel = SENTINEL_PREFIXES.find((p) =>
    String(entry.info.id).startsWith(p),
  );
  if (sentinel) {
    (capture as unknown as Record<string, unknown>).sentinelId = String(
      entry.info.id,
    );
  }

  const textParts: string[] = [];
  const parts = entry.parts ?? [];
  for (const part of parts) {
    const p = part as unknown as Record<string, unknown>;
    if (p.type === "text" && typeof p.text === "string") {
      textParts.push(p.text);
    } else if (p.type === "tool") {
      const state = p.state as Record<string, unknown> | undefined;
      const output = typeof state?.output === "string" ? state.output : "";
      capture.toolParts.push({
        tool: typeof p.tool === "string" ? p.tool : undefined,
        ...captureToolOutput(output),
        ...captureToolInput(state?.input),
      });
    }
  }
  if (textParts.length > 0) capture.text = textParts.join("\n");
  return capture;
}

export function captureView(
  messages: ContextMessageEntry[],
): ViewMessageCapture[] {
  return messages.map(captureMessage);
}
