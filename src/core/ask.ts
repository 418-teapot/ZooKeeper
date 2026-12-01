/** Tool name hosts register for the interactive question tool. */
export const ASK_TOOL_NAME = "ask";

/** One selectable answer; the label is echoed back as the answer text. */
export interface AskOption {
  label: string;
  description?: string;
}

/** Question supplied by a caller, before defaults are applied. */
export interface AskQuestion {
  question: string;
  options?: AskOption[];
  multiple?: boolean;
  allowFreeform?: boolean;
}

/** Question with defaults resolved, ready for validation. */
export interface NormalizedQuestion {
  question: string;
  options: AskOption[];
  multiple: boolean;
  allowFreeform: boolean;
}

/** Normalized question that carries the index of the recommended option. */
export interface AskFormQuestion extends NormalizedQuestion {
  recommended?: number;
}

/** Outcome of one question: an answer, a decline, or no usable UI. */
export type AskResult =
  | {
      status: "answered";
      answer: string[];
      wasCustom: boolean;
    }
  | { status: "declined" }
  | { status: "unavailable"; reason: "timeout" | "aborted" | "no-ui" };

/** Questions asked together, with the abort signal and overall deadline. */
export interface AskRequest {
  questions: AskFormQuestion[];
  signal: AbortSignal;
  timeoutSeconds?: number;
}

/** Host port that renders questions and resolves their results. */
export interface QuestionChannel {
  ask(request: AskRequest): Promise<AskResult[]>;
}

/**
 * Fills in option defaults; a question without options always allows free
 * text.
 */
export function normalizeQuestion(q: AskQuestion): NormalizedQuestion {
  const options = q.options ?? [];
  const allowFreeform = options.length === 0 ? true : (q.allowFreeform ?? true);
  return {
    question: q.question,
    options,
    multiple: q.multiple ?? false,
    allowFreeform,
  };
}

/** Answer verdict with one message per violation; empty errors mean valid. */
export interface AnswerValidation {
  valid: boolean;
  errors: string[];
}

/**
 * A decline or an unavailable result passes. An answer must be non-empty,
 * hold one entry when the question is single-select, and name an option
 * unless custom input is allowed.
 */
export function validateAnswer(
  q: NormalizedQuestion,
  r: AskResult,
): AnswerValidation {
  if (r.status !== "answered") {
    return { valid: true, errors: [] };
  }

  const errors: string[] = [];
  const { answer, wasCustom } = r;

  if (answer.length === 0) {
    errors.push("Answer is empty");
  } else if (answer.some((a) => a.trim() === "")) {
    errors.push("Answer contains a blank entry");
  }

  if (!q.multiple && answer.length > 1) {
    errors.push(
      `Expected at most 1 answer (single-select), got ${answer.length}`,
    );
  }

  if (wasCustom && !q.allowFreeform) {
    errors.push("Custom answer is not allowed for this question");
  }

  if (!wasCustom) {
    const labels = new Set(q.options.map((o) => o.label));
    for (const a of answer) {
      if (!labels.has(a)) {
        errors.push(`Answer "${a}" is not one of the provided options`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/** Renders a result as one line of model-facing text. */
export function formatResultForModel(
  _q: NormalizedQuestion,
  r: AskResult,
): string {
  switch (r.status) {
    case "answered":
      return r.wasCustom
        ? `User wrote: ${r.answer.join(", ")}`
        : `User answered: ${r.answer.join(", ")}`;
    case "declined":
      return "User declined to answer";
    case "unavailable":
      return `User unavailable (${r.reason})`;
  }
}

/**
 * Builds one unavailable result per question for a user who cannot answer.
 */
export function fallbackResults(
  questions: NormalizedQuestion[],
  reason: "timeout" | "aborted" | "no-ui",
): AskResult[] {
  return questions.map(() => ({ status: "unavailable", reason }) as AskResult);
}

/** Collapses whitespace runs into single spaces and trims both ends. */
export function toOneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
