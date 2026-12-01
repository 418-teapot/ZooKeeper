/** Delegation attempt as seen by judges; a missing field skips its check. */
export interface DelegationRequest {
  caller?: string;
  target?: string;
  prompt?: string;
}

/** Judge verdict for a refused request; `cause` names its origin. */
export interface DelegationRefusal {
  reason: string;
  cause?: string;
}

/** Refusal attributed to the judge that produced it. */
export interface DelegationGateRefusal {
  judge: string;
  reason: string;
  cause?: string;
}

/** Named judge; `judge` returns null to allow the request. */
export interface DelegationJudgeContribution {
  name: string;
  needsCaller?: boolean;
  judge(req: DelegationRequest): DelegationRefusal | null;
}

/** Composed gate; returns null when every judge allows the request. */
export type DelegationGate = (
  req: DelegationRequest,
) => DelegationGateRefusal | null;

/** Returns null for an empty judge list; otherwise the first refusal wins. */
export function composeGate(
  judges: DelegationJudgeContribution[],
): DelegationGate | null {
  if (judges.length === 0) return null;
  return (req) => {
    for (const contribution of judges) {
      const refusal = contribution.judge(req);
      if (refusal !== null) {
        return {
          judge: contribution.name,
          reason: refusal.reason,
          ...(refusal.cause !== undefined ? { cause: refusal.cause } : {}),
        };
      }
    }
    return null;
  };
}
