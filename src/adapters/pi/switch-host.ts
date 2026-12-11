import type { SwitchHost } from "../../core/ports/switch.js";
import type { SessionAgentRegistry } from "../../core/session/agent.js";
import type { PiCommandCtx } from "./handoff-target.js";
import { mapDeniedToolsToPi } from "./tool-availability.js";

/** Facts of a pi session start; only reason `new` claims pending work. */
export interface PiSessionStartFacts {
  readonly reason: string | undefined;
  readonly parentSession: string | undefined;
}

/** Work held for the session pi creates next. */
export interface PendingSwitchOps {
  parentSession?: string;
  activeTools?: string[];
  primary?: string;
}

/** One pending switch slot; `stash` before `begin` throws. */
export interface SwitchOpsStore {
  begin(parentSession: string): void;
  stash(ops: PendingSwitchOps): void;
  claim(sessionID: string, facts: PiSessionStartFacts): string | undefined;
  drain(sessionID: string): string[] | undefined;
  abandon(): void;
}

/** Only the pending parent claims, and only one session can claim it. */
export function createSwitchOpsStore(): SwitchOpsStore {
  let pending: PendingSwitchOps | undefined;
  let claimedBy: string | undefined;
  return {
    begin(parentSession) {
      pending = { parentSession };
      claimedBy = undefined;
    },
    stash(ops) {
      if (pending === undefined) {
        throw new Error("尚未开始一次会话替换，无法暂存切换操作。");
      }
      pending = { ...pending, ...ops };
    },
    claim(sessionID, facts) {
      if (pending === undefined || claimedBy !== undefined) return undefined;
      if (facts.reason !== "new") return undefined;
      if (pending.parentSession !== facts.parentSession) return undefined;
      claimedBy = sessionID;
      const primary = pending.primary;
      delete pending.primary;
      return primary;
    },
    drain(sessionID) {
      if (claimedBy !== sessionID) return undefined;
      const tools = pending?.activeTools;
      pending = undefined;
      claimedBy = undefined;
      return tools;
    },
    abandon() {
      if (claimedBy !== undefined) return;
      pending = undefined;
    },
  };
}

/** Runtime state the switch host shares with the handoff identity. */
export interface PiSwitchState {
  readonly sessionAgents: SessionAgentRegistry;
  readonly switchOps: SwitchOpsStore;
}

/** Primary agent of a session and the switch it publishes. */
export interface PiHandoffIdentity {
  getPrimary(sessionID: string): string | undefined;
  setPrimary(sessionID: string, name: string | undefined): void;
  publishPrimary(parentSession: string, name: string): void;
  dropPending(): void;
}

function sessionPrimaryBinding(
  state: PiSwitchState,
): Pick<PiHandoffIdentity, "getPrimary" | "setPrimary"> {
  return {
    getPrimary: (sessionID) => state.sessionAgents.resolve(sessionID),
    setPrimary: (sessionID, name) => {
      if (name === undefined) state.sessionAgents.delete(sessionID);
      else state.sessionAgents.bind(sessionID, name);
    },
  };
}

/** Keeps the primary in the session registry and pending work in the stash. */
export function createPiHandoffIdentity(
  state: PiSwitchState,
): PiHandoffIdentity {
  return {
    ...sessionPrimaryBinding(state),
    publishPrimary: (parentSession, name) => {
      state.switchOps.begin(parentSession);
      state.switchOps.stash({ primary: name });
    },
    dropPending: () => state.switchOps.abandon(),
  };
}

/** Host calls the switch controller makes. */
export interface PiSwitchHostDeps {
  getBaselineTools(): string[] | undefined;
  refreshFleetWidget(sessionID: string): void;
  getCommandCtx(sessionID: string): PiCommandCtx | undefined;
  setContext(sessionID: string, ctx: unknown): void;
}

/** Switch host plus the pending claim calls the lifecycle drives. */
export interface PiSwitchHostController {
  host: SwitchHost;
  claimPending(sessionID: string, facts: PiSessionStartFacts): void;
  drainPendingOps(sessionID: string): string[] | undefined;
}

function trimDeniedTools(
  baseline: string[] | undefined,
  deniedTools: readonly string[],
): { nextTools: string[] | undefined; removed: string[] } {
  if (baseline === undefined || baseline.length === 0) {
    return { nextTools: undefined, removed: [] };
  }
  const denied = new Set(mapDeniedToolsToPi(deniedTools));
  const removed: string[] = [];
  const nextTools = baseline.filter((tool) => {
    if (denied.has(tool)) {
      removed.push(tool);
      return false;
    }
    return true;
  });
  return { nextTools, removed };
}

/** Needs a command context with `newSession`; without one it throws. */
export function createPiSwitchHost(
  deps: PiSwitchHostDeps,
  state: PiSwitchState,
): PiSwitchHostController {
  const { switchOps } = state;
  const binding = sessionPrimaryBinding(state);

  const host: SwitchHost = {
    getPrimary: binding.getPrimary,
    switchPrimary: async (sessionID, name, deniedTools) => {
      const cmdCtx = deps.getCommandCtx(sessionID);
      if (!cmdCtx?.newSession) {
        throw new Error(
          "pi session replacement API is not available. " +
            "Ensure the pi command context exposes newSession.",
        );
      }

      const previous = binding.getPrimary(sessionID);
      const { nextTools, removed } = trimDeniedTools(
        deps.getBaselineTools(),
        deniedTools,
      );

      // pi reads the target primary when creating the replacement session.
      binding.setPrimary(sessionID, name);
      switchOps.begin(sessionID);
      switchOps.stash({ primary: name });

      let result: { cancelled: boolean };
      try {
        result = await cmdCtx.newSession({
          parentSession: sessionID,
          withSession: (newCtx) => {
            const newSessionID = newCtx.sessionManager?.getSessionId();
            if (newSessionID !== undefined) {
              deps.setContext(newSessionID, newCtx);
              deps.refreshFleetWidget(newSessionID);
            }
            if (nextTools !== undefined) {
              switchOps.stash({ activeTools: nextTools });
            }
          },
        });
      } catch (err) {
        binding.setPrimary(sessionID, previous);
        switchOps.abandon();
        throw err;
      }

      if (result?.cancelled === true) {
        binding.setPrimary(sessionID, previous);
        switchOps.abandon();
        throw new Error(
          "Primary switch cancelled: the new session was not created.",
        );
      }

      return { removed };
    },
  };

  return {
    host,
    claimPending(sessionID, facts) {
      const primary = switchOps.claim(sessionID, facts);
      if (primary !== undefined) state.sessionAgents.bind(sessionID, primary);
    },
    drainPendingOps(sessionID) {
      return switchOps.drain(sessionID);
    },
  };
}
