import { checkDelegationTarget } from "../../core/subagent/target.js";
import { defineHook } from "../../core/unit.js";
import { judgeDelegationTarget } from "./hook.js";

export { judgeDelegationTarget };

/** Registry unit of the delegation gate on caller and target. */
export const unit = defineHook({
  name: "subagent-delegation",
  needs: ["resolveCallerAgent", "agentModes"],
  uses: ["agents"],
  create(caps, uses) {
    return {
      delegation: [
        {
          name: "judgeDelegationTarget",
          needsCaller: true,
          judge(req) {
            const refusal = judgeDelegationTarget(req);
            if (refusal !== null || !req.target) return refusal;
            const verdict = checkDelegationTarget(
              req.target,
              caps.agentModes,
              uses.agents,
            );
            return verdict.kind === "refused"
              ? { reason: verdict.reason, cause: verdict.cause }
              : null;
          },
        },
      ],
    };
  },
});
