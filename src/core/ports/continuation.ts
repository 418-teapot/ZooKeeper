import type { ContinuationConfig } from "../config-types.js";

/** Continuation settings; maxWakes bounds the nudge per session. */
export interface ContinuationPort {
  continuationConfig: ContinuationConfig;
}
