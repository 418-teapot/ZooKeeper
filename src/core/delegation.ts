const DELEGATION_ALLOWLIST: Record<string, string[]> = {
  mola: ["lynx", "spider"],
  beaver: ["lynx", "spider"],
};

const CALLER_GUIDANCE: Record<string, string> = {
  mola: "For implementation work, add to the plan TODOs — execution belongs to dolphin.",
  beaver:
    "For needs beyond codebase search or web research, surface the gap to your orchestrator rather than delegating to another agent.",
};

/** Verdict for one delegation attempt; `reason` explains a refusal. */
export interface DelegationResult {
  allowed: boolean;
  reason?: string;
}

/** Checks the caller's allowlist; a caller with no entry may delegate. */
export function isDelegationAllowed(
  callerAgent: string,
  targetSubagent: string,
): DelegationResult {
  const allowed = DELEGATION_ALLOWLIST[callerAgent];
  if (!allowed) return { allowed: true };

  if (!allowed.includes(targetSubagent)) {
    const list = allowed.join(" and ");
    const guidance =
      CALLER_GUIDANCE[callerAgent] ??
      "For needs beyond codebase search or web research, surface the gap to your orchestrator rather than delegating to another agent.";
    return {
      allowed: false,
      reason:
        `${callerAgent} can only delegate to ${list}. ` +
        `"${targetSubagent}" is not allowed.\n\n` +
        `Allowed targets:\n` +
        `- lynx — codebase search, file discovery, structural analysis\n` +
        `- spider — web research, API documentation lookup\n\n` +
        `${guidance}`,
    };
  }

  return { allowed: true };
}
