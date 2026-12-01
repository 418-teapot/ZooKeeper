export const MARKERS = {
  todo: "E2E-TODO: 创建 alpha 计划并逐项完成",
  view: "E2E-VIEW: 读回当前计划",
  subagent: "E2E-SUBAGENT: 委派给 lynx",
  nested: "E2E-NESTED: 嵌套委派 beaver 再委派 spider",
  subagentTimeout: "E2E-SUBAGENT-TIMEOUT: 委派一个会挂起的子任务",
} as const;

export const HANG_CHILD_TAG = "E2E-HANG-CHILD";

export const SUBAGENT_TIMEOUT_SECONDS = 2;

export const SUBAGENT_TIMEOUT_TEXT = "子 agent 运行超时，未在限定时间内完成。";

export const HANG_ESCAPE_MS = 15_000;

export const TOOL_VISIBILITY_PROMPT = "E2E-ASK: 记录工具可见性";

export const ALPHA_PHASE = "alpha";

export const ALPHA_TASKS = ["alpha-step-1", "alpha-step-2", "alpha-step-3"];

export const CHILD_TAG = "run1";

export const CHILD_REPLY = `CHILD-OK:${CHILD_TAG}`;

export const NEST_LEVEL2_TAG = "E2E-NEST-L2";

export const NESTED_CHILD_TAG = "spider";

export const NESTED_CHILD_REPLY = `CHILD-OK:${NESTED_CHILD_TAG}`;

export const PLAN_COMPLETE_TEXT = "Overall: 3/3 done, 0 open.";

export const PLAN_EMPTY_TEXT = "Todo list is empty.";

export const REQUIRED_TOOLS = ["todo", "subagent"] as const;

export const SESSION_START_REASONS = [
  "startup",
  "reload",
  "new",
  "resume",
  "fork",
] as const;

export const PLAN_OPS = ["init", "done", "done", "done", "view"] as const;

export const CONTEXT_ANCHOR_PROMPT = "E2E-CTX-ANCHOR: 上下文基线开场";

export const CONTEXT_TARGET_PROMPT = "E2E-CTX-TARGET";

export const CONTEXT_TARGET_TURNS = 1;

export const CONTEXT_TARGET_TAGS = ["CTX-TARGET-1", "CTX-TARGET-2"] as const;

export const CONTEXT_TARGET_REPLY_CHARS = 4500;

export const CONTEXT_FILL_PROMPT = "E2E-CTX-FILL";

export const CONTEXT_FILL_TURNS = 13;

export const CONTEXT_SEGMENT_CHARS = 3000;

export const CONTEXT_COMPRESS_PROMPT = "E2E-CTX-COMPRESS: 压缩目标工作回复";

export const CONTEXT_DECOMPRESS_PROMPT = "E2E-CTX-DECOMPRESS: 恢复刚压缩的块";

export const CONTEXT_BLOCK_TITLE = "目标段：助手工作回复";

export const CONTEXT_SUMMARY_TAG = "TARGET-SUMMARY-BODY";

export const CONTEXT_SUMMARY_BODY = `${CONTEXT_SUMMARY_TAG}: 目标工作回复已折叠为摘要。`;

export const CONTEXT_BLOCK_ID = "b1";

export const CONTEXT_BLOCK_MESSAGES = 1;

export const CONTEXT_BLOCK_LABEL = `[Block ${CONTEXT_BLOCK_ID} · ${CONTEXT_BLOCK_MESSAGES} 条] ${CONTEXT_BLOCK_TITLE}`;

export const VIEW_TAGS = [...CONTEXT_TARGET_TAGS, CONTEXT_SUMMARY_TAG] as const;
