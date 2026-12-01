import {
  ASK_TOOL_NAME,
  type AskFormQuestion,
  type AskResult,
  fallbackResults,
  formatResultForModel,
  type NormalizedQuestion,
  normalizeQuestion,
  toOneLine,
  validateAnswer,
} from "../core/ask.js";
import { createSequencer } from "../core/sequencer.js";
import { stripTerminalSequences } from "../core/terminal-sequences.js";
import {
  defineTool,
  type ToolCallContext,
  type ToolDefinition,
  type ToolResult,
} from "../core/unit.js";
import { log } from "../utils/logger.js";

/** One asked question paired with the answer it received. */
export interface AskQuestionDetail {
  question: string;
  result: AskResult;
}

/** Structured tool data: the questions that were asked and their results. */
export interface AskToolData {
  questions: AskQuestionDetail[];
}

/** Model-facing text plus structured data for one ask call. */
export interface AskAssembly {
  text: string;
  data: AskToolData;
}

function argError(message: string): Error {
  return new Error(`ask 工具参数错误：${message}`);
}

function sanitizeModelText(text: string): string {
  return stripTerminalSequences(text);
}

function parseOption(
  raw: unknown,
  qIndex: number,
  oIndex: number,
): {
  label: string;
  description?: string;
} {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw argError(
      `第 ${qIndex + 1} 个问题的 options[${oIndex}] 必须是对象（{label, description?}）。`,
    );
  }
  const item = raw as Record<string, unknown>;
  if (typeof item.label !== "string") {
    throw argError(
      `第 ${qIndex + 1} 个问题的 options[${oIndex}].label 必须是非空字符串。`,
    );
  }
  const label = sanitizeModelText(item.label);
  if (label.trim().length === 0) {
    throw argError(
      `第 ${qIndex + 1} 个问题的 options[${oIndex}].label 必须是非空字符串。`,
    );
  }
  const rawDescription =
    typeof item.description === "string"
      ? sanitizeModelText(item.description)
      : undefined;
  return {
    label,
    ...(rawDescription !== undefined && rawDescription.length > 0
      ? { description: rawDescription }
      : {}),
  };
}

function parseQuestion(raw: unknown, index: number): AskFormQuestion {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw argError(`questions[${index}] 必须是问题对象。`);
  }
  const item = raw as Record<string, unknown>;
  if (typeof item.question !== "string") {
    throw argError(`questions[${index}].question 必须是非空字符串。`);
  }
  const question = sanitizeModelText(item.question);
  if (question.trim().length === 0) {
    throw argError(`questions[${index}].question 必须是非空字符串。`);
  }
  let options: { label: string; description?: string }[] = [];
  if (item.options !== undefined) {
    if (!Array.isArray(item.options)) {
      throw argError(
        `questions[${index}].options 必须是候选项数组（每项 {label, description?}）。`,
      );
    }
    options = item.options.map((opt, oIndex) =>
      parseOption(opt, index, oIndex),
    );
  }
  const normalized = normalizeQuestion({
    question,
    options,
    multiple: typeof item.multiple === "boolean" ? item.multiple : undefined,
    allowFreeform:
      typeof item.allowFreeform === "boolean" ? item.allowFreeform : undefined,
  });
  const rec = item.recommended;
  const recommended =
    typeof rec === "number" && Number.isFinite(rec) && rec >= 0
      ? Math.floor(rec)
      : undefined;
  return {
    ...normalized,
    ...(recommended !== undefined ? { recommended } : {}),
  };
}

/** Parses the questions argument; malformed input throws a usage error. */
export function parseAskArgs(args: unknown): AskFormQuestion[] {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw argError("请提供包含 questions 数组的对象。");
  }
  const raw = (args as Record<string, unknown>).questions;
  if (!Array.isArray(raw)) {
    throw argError(
      "questions 必须是问题数组，每项 {question, options?, multiple?, allowFreeform?, recommended?}。",
    );
  }
  if (raw.length === 0) {
    throw argError("questions 不能为空，至少提供一个问题。");
  }
  return raw.map((item, index) => parseQuestion(item, index));
}

/** Formats every question and answer into text plus structured data. */
export function assembleAskResults(
  questions: NormalizedQuestion[],
  results: AskResult[],
): AskAssembly {
  const lines: string[] = [];
  const data: AskToolData = { questions: [] };
  for (let i = 0; i < questions.length; i++) {
    const question = questions[i];
    const result =
      results[i] ??
      ({
        status: "unavailable",
        reason: "aborted",
      } as AskResult);
    lines.push(
      `Q${i + 1}: ${toOneLine(question.question)} => ${formatResultForModel(question, result)}`,
    );
    data.questions.push({ question: question.question, result });
  }
  return { text: lines.join("\n"), data };
}

/** Downgrades an answer that fails validation to unavailable/aborted. */
export function guardAnswers(
  questions: NormalizedQuestion[],
  results: AskResult[],
): AskResult[] {
  return results.map((result, i) => {
    const question = questions[i];
    if (question === undefined || result === undefined) return result;
    const check = validateAnswer(question, result);
    if (check.valid) return result;
    log.warn({
      hook: "ask-tool",
      event: "invalid_answer",
      index: i,
      errors: check.errors,
    });
    return { status: "unavailable", reason: "aborted" } as AskResult;
  });
}

function toResult(assembly: AskAssembly): ToolResult {
  return { text: assembly.text, data: assembly.data };
}

/** Builds the ask tool; calls run serialized so dialogs never overlap. */
export function createAskTool(timeoutSeconds?: number): ToolDefinition {
  const runSerialized = createSequencer();

  return {
    description:
      "向用户提问并等待回答：只有在缺少用户决策就无法继续时才能使用。一次可提交多个问题，每个问题支持单选/多选、可选描述、推荐项，并默认允许自由输入。用户拒答或超时都会作为正常结果返回，不要据此反复追问。",
    args: {
      questions: {
        type: "array",
        description:
          "要提问的问题数组，每项 {question, options?, multiple?, allowFreeform?, recommended?}。",
        items: {
          type: "object",
          description: "单个问题。",
          properties: {
            question: {
              type: "string",
              description: "问题文本。",
            },
            options: {
              type: "array",
              description:
                "候选项数组，每项 {label, description?}；省略或留空则只能自由输入。",
              items: {
                type: "object",
                description: "候选项。",
                properties: {
                  label: {
                    type: "string",
                    description: "候选项文本。",
                  },
                  description: {
                    type: "string",
                    description: "候选项的补充说明。",
                  },
                },
                required: ["label"],
              },
            },
            multiple: {
              type: "boolean",
              description: "是否允许多选（默认单选）。",
            },
            allowFreeform: {
              type: "boolean",
              description:
                "是否允许用户自行输入（默认允许；无候选项时强制开启）。",
            },
            recommended: {
              type: "number",
              description: "推荐候选项在 options 中的索引。",
            },
          },
          required: ["question"],
        },
      },
    },
    required: ["questions"],
    async execute(args, call: ToolCallContext): Promise<ToolResult> {
      const questions = parseAskArgs(args);
      return runSerialized(async () => {
        const channel = call.questionChannel;
        if (channel === undefined) {
          return toResult(
            assembleAskResults(questions, fallbackResults(questions, "no-ui")),
          );
        }
        const results = await channel.ask({
          questions,
          signal: call.signal,
          ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
        });
        return toResult(
          assembleAskResults(questions, guardAnswers(questions, results)),
        );
      });
    },
  };
}

/** Registry unit of the ask tool and its host timeout budget. */
export const unit = defineTool({
  name: ASK_TOOL_NAME,
  needs: ["askQuestionChannel"],
  wants: ["askTimeoutSeconds"],
  create(caps) {
    return createAskTool(caps.askTimeoutSeconds);
  },
});
