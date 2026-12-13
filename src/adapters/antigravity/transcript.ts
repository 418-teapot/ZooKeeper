import { readFileSync } from "node:fs";
import { isRecord } from "../../core/records.js";
import type { TodoItemView, TodoStatus } from "../../core/todo/types.js";

const STEP_STATUS_MAP: Readonly<Record<string, TodoStatus>> = {
  pending: "pending",
  in_progress: "in_progress",
  done: "completed",
  skipped: "abandoned",
  failed: "blocked",
};

function readLines(transcriptPath: string): string[] {
  if (transcriptPath.trim().length === 0) return [];
  try {
    return readFileSync(transcriptPath, "utf-8").split(/\r?\n/);
  } catch {
    return [];
  }
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractStepsFromCall(call: unknown): TodoItemView[] | null {
  if (!isRecord(call) || call.name !== "update_steps") return null;
  if (!isRecord(call.args) || !Array.isArray(call.args.steps)) return null;

  const items: TodoItemView[] = [];
  for (const step of call.args.steps) {
    if (
      !isRecord(step) ||
      typeof step.title !== "string" ||
      typeof step.status !== "string"
    ) {
      continue;
    }
    if (!Object.hasOwn(STEP_STATUS_MAP, step.status)) continue;
    items.push({
      content: step.title,
      status: STEP_STATUS_MAP[step.status],
    });
  }
  return items;
}

/**
 * Reads the latest `update_steps` list from `transcript_full.jsonl`.
 * Returns an empty array when the file is missing or unreadable.
 */
export function readLatestTodosFromTranscript(
  transcriptPath: string,
): TodoItemView[] {
  const lines = readLines(transcriptPath);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const entry = parseJsonLine(lines[i]);
    if (
      entry === null ||
      entry.type !== "PLANNER_RESPONSE" ||
      !Array.isArray(entry.tool_calls)
    ) {
      continue;
    }
    for (let j = entry.tool_calls.length - 1; j >= 0; j -= 1) {
      const items = extractStepsFromCall(entry.tool_calls[j]);
      if (items !== null) return items;
    }
  }
  return [];
}

export interface TrailingSubagentMessageOptions {
  readonly excludeSenderId?: string;
}

function extractSubagentSenderId(content: string): string | null {
  if (!content.includes("[Message] ")) return null;
  const match = /(?:^|\s)sender=(\S+)/.exec(content);
  return match ? match[1] : null;
}

function hasInvokeSubagentCall(entry: Record<string, unknown>): boolean {
  if (entry.type !== "PLANNER_RESPONSE" || !Array.isArray(entry.tool_calls)) {
    return false;
  }
  return entry.tool_calls.some(
    (call) => isRecord(call) && call.name === "invoke_subagent",
  );
}

/**
 * Reports whether the transcript tail since the last planner or user step
 * contains a subagent `SYSTEM_MESSAGE` from a non-excluded sender and the
 * transcript already contains at least one `invoke_subagent` tool call.
 */
export function hasTrailingSubagentMessage(
  transcriptPath: string,
  options?: TrailingSubagentMessageOptions,
): boolean {
  const excludeSenderId = options?.excludeSenderId;
  const lines = readLines(transcriptPath);
  let foundTrailingSubagent = false;

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const entry = parseJsonLine(lines[i]);
    if (entry === null) continue;

    if (!foundTrailingSubagent) {
      if (entry.type === "PLANNER_RESPONSE" || entry.type === "USER_INPUT") {
        return false;
      }
      if (
        entry.type === "SYSTEM_MESSAGE" &&
        typeof entry.content === "string"
      ) {
        const senderId = extractSubagentSenderId(entry.content);
        if (senderId !== null && senderId !== excludeSenderId) {
          foundTrailingSubagent = true;
        }
      }
      continue;
    }

    if (hasInvokeSubagentCall(entry)) {
      return true;
    }
  }
  return false;
}
