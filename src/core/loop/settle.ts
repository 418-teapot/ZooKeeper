/** Why the host loop stopped; only a settled stop allows a wake. */
export type StopCause = "settled" | "awaiting-input" | "aborted";

/** Strategy answer: wake with text, or stay silent with a reason. */
export type Decision<R extends string = string> =
  | { kind: "wake"; text: string }
  | { kind: "silence"; reason: R };

/** Values every strategy receives in one settle round. */
export interface SettledInput {
  sessionID: string;
  hadActivity: boolean;
  signal: AbortSignal;
}

/** Host report that starts one settle round. */
export interface SettleRequest {
  cause: StopCause;
  hadActivity: boolean;
  signal: AbortSignal;
}

/** One strategy of the wake loop; its name is unique per engine. */
export interface SettledContribution {
  name: string;
  /** Per-session wake budget; after a wake handler idles until new activity. */
  maxWakes: number;
  handle(input: SettledInput): Promise<Decision>;
}
