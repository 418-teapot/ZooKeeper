import { log } from "../utils/logger.js";

/** Why a nudge was skipped; without `event` the skip logs nothing. */
export interface NudgeSkip {
  event?: string;
  fields?: Record<string, unknown>;
}

/** Returns a skip record to block the nudge, or null to continue. */
export type NudgeGuard = () => NudgeSkip | null;

/** Nudge matched by tool name; `text` is appended to the tool output. */
export interface NudgeRule {
  matches: (tool: string) => boolean;
  guards?: NudgeGuard[];
  text: () => string | Promise<string>;
  event: string;
  fields?: () => Record<string, unknown>;
}

/** Tool result and the rules to evaluate; `output` is mutated in place. */
export interface NudgeContext {
  hook: string;
  sessionID: string;
  callID?: string;
  tool: string;
  output: { output?: string };
  gateSkip?: NudgeSkip;
  rules: NudgeRule[];
}

function emitSkip(ctx: NudgeContext, skip?: NudgeSkip): void {
  if (!skip?.event) return;
  log.debug({
    ...skip.fields,
    hook: ctx.hook,
    event: skip.event,
    sessionId: ctx.sessionID,
    callId: ctx.callID,
  });
}

function finish(ctx: NudgeContext, rule: NudgeRule, text: string): void {
  ctx.output.output = `${ctx.output.output ?? ""}\n\n${text}`;
  log.info({
    ...rule.fields?.(),
    hook: ctx.hook,
    event: rule.event,
    sessionId: ctx.sessionID,
    callId: ctx.callID,
  });
}

/** Appends the first matching rule's text; async text returns a promise. */
export function applyNudge(ctx: NudgeContext): void | Promise<void> {
  const tool = ctx.tool.toLowerCase();
  const rule = ctx.rules.find((r) => r.matches(tool));

  if (!rule) {
    emitSkip(ctx, ctx.gateSkip);
    return;
  }

  for (const guard of rule.guards ?? []) {
    const skip = guard();
    if (skip) {
      emitSkip(ctx, skip);
      return;
    }
  }

  const produced = rule.text();
  if (typeof produced === "string") {
    finish(ctx, rule, produced);
    return;
  }
  return produced.then((text) => finish(ctx, rule, text));
}
