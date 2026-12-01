import {
  CONTEXT_ANCHOR_PROMPT,
  CONTEXT_FILL_PROMPT,
  CONTEXT_FILL_TURNS,
  CONTEXT_SEGMENT_CHARS,
  CONTEXT_TARGET_PROMPT,
  CONTEXT_TARGET_TURNS,
} from "../harness/constants.js";
import type { ScenarioContext } from "../harness/scenario-runtime.js";

const FILLER_UNIT = "这是一段用于跨过上下文压缩阈值的占位历史记录。";

function segmentBody(tag: string): string {
  const head = `[${tag}] `;
  let text = head;
  while (text.length < CONTEXT_SEGMENT_CHARS) text += FILLER_UNIT;
  return text.slice(0, Math.max(CONTEXT_SEGMENT_CHARS, head.length));
}

export function targetPrompt(position: number): string {
  return `${CONTEXT_TARGET_PROMPT}: 执行这项历史工作 ${position}`;
}

export function fillerPrompt(turn: number): string {
  return `${CONTEXT_FILL_PROMPT} ${turn}: ${segmentBody(`CTX-FILL-${turn}`)}`;
}

export async function primeContextHistory(ctx: ScenarioContext): Promise<void> {
  await ctx.pi.prompt(CONTEXT_ANCHOR_PROMPT);
  for (let position = 1; position <= CONTEXT_TARGET_TURNS; position += 1) {
    await ctx.pi.prompt(targetPrompt(position));
  }
  for (let turn = 1; turn <= CONTEXT_FILL_TURNS; turn += 1) {
    await ctx.pi.prompt(fillerPrompt(turn));
  }
  const state = await ctx.pi.state();
  ctx.checks.info(
    "history_primed",
    "真实对话已跨过压缩保护窗口",
    `turns=${CONTEXT_TARGET_TURNS + CONTEXT_FILL_TURNS + 1} messages=${state.messageCount} charsPerSegment=${CONTEXT_SEGMENT_CHARS}`,
  );
}
