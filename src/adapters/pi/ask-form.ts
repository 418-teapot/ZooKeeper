import {
  type AskResult,
  fallbackResults,
  type QuestionChannel,
} from "../../core/ask.js";
import { log } from "../../utils/logger.js";
import {
  type AskDialog,
  type AskDialogOutcome,
  type AskDialogQuestion,
  type AskDialogThemeLike,
  type AskDialogTuiLike,
  createAskDialog,
} from "./tui/ask-dialog.js";

export type {
  AskDialogComponent,
  AskDialogOutcome,
  AskDialogQuestion,
} from "./tui/ask-dialog.js";

interface PiAskContext {
  mode?: unknown;
  ui?: { custom?: unknown };
}

/** Builds the ask channel from the pi TUI; undefined without custom UI. */
export function createPiQuestionChannel(
  hostCtx: unknown,
): QuestionChannel | undefined {
  const ctx = (hostCtx ?? {}) as PiAskContext;
  const custom = ctx.ui?.custom;
  if (ctx.mode !== "tui" || typeof custom !== "function") return undefined;
  const present = custom as (factory: unknown, options?: unknown) => unknown;
  return {
    ask(request) {
      return presentAskForm({
        questions: request.questions,
        custom: present,
        ...(request.timeoutSeconds !== undefined
          ? { timeoutSeconds: request.timeoutSeconds }
          : {}),
        signal: request.signal,
      });
    },
  };
}

/** Shows the ask dialog in the pi TUI; aborted runs return fallbacks. */
export async function presentAskForm(opts: {
  questions: AskDialogQuestion[];
  custom: (factory: unknown, options?: unknown) => unknown;
  timeoutSeconds?: number;
  signal?: AbortSignal;
}): Promise<AskResult[]> {
  const { questions, custom } = opts;
  if (opts.signal?.aborted) return fallbackResults(questions, "aborted");

  let dialog: AskDialog | undefined;
  let abortBeforeMount = false;
  const onAbort = () => {
    if (dialog === undefined) abortBeforeMount = true;
    else dialog.abort();
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const outcome = (await custom(
      (tui: unknown, theme: unknown, _keybindings: unknown, done: unknown) => {
        dialog = createAskDialog({
          questions,
          tui: tui as AskDialogTuiLike,
          theme: theme as AskDialogThemeLike,
          done: (result: AskDialogOutcome) => {
            (done as (outcome: AskDialogOutcome) => void)(result);
          },
          ...(opts.timeoutSeconds !== undefined
            ? { timeoutSeconds: opts.timeoutSeconds }
            : {}),
        });
        if (abortBeforeMount) dialog.abort();
        return dialog.component;
      },
    )) as AskDialogOutcome | undefined;
    return outcome?.results ?? fallbackResults(questions, "aborted");
  } catch (error) {
    log.warn({
      hook: "ask-tool",
      event: "custom_rejected",
      error: error instanceof Error ? error.message : String(error),
    });
    return fallbackResults(questions, "aborted");
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
}
