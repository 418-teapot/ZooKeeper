import type { PiAgentMessage } from "../../../../../src/adapters/pi/types.js";
import type { CompressRangeInput } from "../../../../../src/core/context/compress.js";
import {
  assistantMsg,
  textPart,
  toolCallPart,
  toolResultMsg,
  userMsg,
} from "../messages.js";

export const LONG_OUTPUT = "x".repeat(8000);

export const SHORT_OUTPUT = "y".repeat(100);

function piLinesOf(v1Index: number): { first: number; last: number } {
  const line = v1Index + 1;
  return { first: line, last: line };
}

export function refFor(v1Index: number): string {
  return `m${String(piLinesOf(v1Index).first).padStart(4, "0")}`;
}

export function lastRefFor(v1Index: number): string {
  return `m${String(piLinesOf(v1Index).last).padStart(4, "0")}`;
}

export function longConversation(sessionID: string): PiAgentMessage[] {
  return conversation(sessionID, LONG_OUTPUT);
}

export function shortConversation(sessionID: string): PiAgentMessage[] {
  return conversation(sessionID, SHORT_OUTPUT);
}

function conversation(sessionID: string, output: string): PiAgentMessage[] {
  const msgs: PiAgentMessage[] = [userMsg("开场问题", { id: "u0" })];
  for (let i = 1; i <= 28; i++) {
    msgs.push(
      assistantMsg([toolCallPart(`c-${i}`, "bash", { cmd: "x" })], {
        id: `a${i}`,
      }),
    );
    msgs.push(
      toolResultMsg(`c-${i}`, "bash", [textPart(output)], { id: `tr${i}` }),
    );
  }
  msgs.push(userMsg("最后一个问题", { id: "u29" }));
  msgs.push(assistantMsg([textPart("回答完毕")], { id: "a30" }));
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
    toRef: lastRefFor(toIndex),
    title,
    summary,
  };
}
