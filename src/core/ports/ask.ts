import type { QuestionChannel } from "../ask.js";

/** Resolves the ask channel per host context; undefined disables ask. */
export type QuestionChannelProvider = (
  hostCtx: unknown,
) => QuestionChannel | undefined;

/** Ask channel provider plus the timeout that bounds one question. */
export interface AskPort {
  askQuestionChannel: QuestionChannelProvider;
  askTimeoutSeconds: number;
}
