import type { OpenCodeMessage } from "../../../../../src/adapters/opencode/types.js";
import type { CompressRangeInput } from "../../../../../src/core/context/compress.js";
import {
  assistantMsg,
  textPart,
  toolCallPart,
  toolMsg,
  toolResultPart,
  userMsg,
} from "../messages.js";

export const LONG_OUTPUT = "x".repeat(8000);

export const SHORT_OUTPUT = "y".repeat(100);

export function refFor(index: number): string {
  return `m${String(index + 1).padStart(4, "0")}`;
}

export function longConversation(_sessionID: string): OpenCodeMessage[] {
  return conversation(LONG_OUTPUT);
}

export function shortConversation(_sessionID: string): OpenCodeMessage[] {
  return conversation(SHORT_OUTPUT);
}

function conversation(output: string): OpenCodeMessage[] {
  const msgs: OpenCodeMessage[] = [userMsg("开场问题", { id: "u0" })];
  for (let i = 1; i <= 28; i++) {
    msgs.push(
      assistantMsg([toolCallPart(`c-${i}`, "bash", { cmd: "x" })], {
        id: `a${i}`,
      }),
    );
    msgs.push(
      toolMsg([toolResultPart(`c-${i}`, "bash", output)], { id: `tr${i}` }),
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
    toRef: refFor(toIndex),
    title,
    summary,
  };
}
