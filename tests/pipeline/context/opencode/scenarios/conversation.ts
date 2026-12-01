import type { ContextMessageEntry } from "../../../../../src/adapters/opencode/types.js";
import type { CompressRangeInput } from "../../../../../src/core/context/compress.js";
import { msg, textPart, toolPart } from "../messages.js";

export const LONG_OUTPUT = "x".repeat(8000);

export const SHORT_OUTPUT = "y".repeat(100);

export function refFor(index: number): string {
  return `m${String(index + 1).padStart(4, "0")}`;
}

export function longConversation(sessionID: string): ContextMessageEntry[] {
  return conversation(sessionID, LONG_OUTPUT);
}

export function shortConversation(sessionID: string): ContextMessageEntry[] {
  return conversation(sessionID, SHORT_OUTPUT);
}

function conversation(
  sessionID: string,
  output: string,
): ContextMessageEntry[] {
  const msgs: ContextMessageEntry[] = [
    msg("user", "u0", [textPart("开场问题")], sessionID),
  ];
  for (let i = 1; i <= 28; i++) {
    msgs.push(
      msg("assistant", `a${i}`, [toolPart(`c-${i}`, output, { cmd: "x" })]),
    );
  }
  msgs.push(msg("user", "u29", [textPart("最后一个问题")]));
  msgs.push(msg("assistant", "a30", [textPart("回答完毕")]));
  return msgs;
}

export function makeRange(
  fromIndex: number,
  toIndex: number,
  title = "执行命令主题",
  summary = "用户请求执行命令，助手完成了操作。",
): CompressRangeInput {
  return {
    fromRef: refFor(fromIndex),
    toRef: refFor(toIndex),
    title,
    summary,
  };
}
