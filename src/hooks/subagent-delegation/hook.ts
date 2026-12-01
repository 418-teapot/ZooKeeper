import { isDelegationAllowed } from "../../core/delegation.js";
import type { DelegationRefusal, DelegationRequest } from "../../core/gate.js";

/** Refuses a delegation without a caller identity or outside the allow list. */
export function judgeDelegationTarget(
  req: DelegationRequest,
): DelegationRefusal | null {
  if (!req.caller) {
    return {
      reason: "无法确定调用者身份：不能校验委派白名单，已拒绝本次委派。",
    };
  }
  if (!req.target) return null;
  const result = isDelegationAllowed(req.caller, req.target);
  if (!result.allowed) {
    return { reason: result.reason ?? "委派被拒绝。" };
  }
  return null;
}
