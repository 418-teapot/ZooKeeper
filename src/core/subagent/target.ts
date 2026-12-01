import type { AgentModeMap } from "../config-types.js";

/** Reason a delegation target was rejected. */
export type TargetRefusalCause = "not-a-subagent" | "not-selected";

/** Whether delegation may proceed, plus the refusal text when not. */
export type TargetVerdict =
  | { readonly kind: "ok" }
  | {
      readonly kind: "refused";
      readonly cause: TargetRefusalCause;
      readonly reason: string;
    };

/** Accept a target only when it is a configured, enabled subagent. */
export function checkDelegationTarget(
  target: string,
  modes: AgentModeMap | undefined,
  selected: readonly string[],
): TargetVerdict {
  if (modes?.[target] !== "subagent") {
    return {
      kind: "refused",
      cause: "not-a-subagent",
      reason: `"${target}" 不是可委派的子 agent：仅在配置中声明 mode = "subagent" 的 agent 才能作为委派目标。`,
    };
  }
  if (!selected.includes(target)) {
    return {
      kind: "refused",
      cause: "not-selected",
      reason: `"${target}" 未在当前 profile 的 agents 中启用：只能委派给配置中声明为 subagent 且已启用的 agent。`,
    };
  }
  return { kind: "ok" };
}
