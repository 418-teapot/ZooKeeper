import {
  type RunRegistry,
  TERMINAL_STATUSES,
  type UpdateRunPatch,
} from "../../core/subagent/registry.js";
import { log } from "../../utils/logger.js";

const TOKEN_POLL_INTERVAL_MS = 500;

const TOKEN_READ_MESSAGE_LIMIT = 20;

/** Client, run registry, and message fetchers the subagent source needs. */
export interface SubagentSourceDeps {
  runs: RunRegistry;
  client: {
    session: {
      messages(options: {
        sessionID: string;
        limit?: number;
      }): Promise<unknown>;
    };
  };
  state: unknown;
  parentSessionId: string;
  fetchSessionMessages: (sessionId: string) => Promise<unknown[]>;
}

/** Host event handlers and reconcile call that keep subagent runs current. */
export interface SubagentSource {
  onToolPartUpdated: (event: { properties?: Record<string, unknown> }) => void;
  onSessionIdle: (event: { properties?: Record<string, unknown> }) => void;
  onSessionError: (event: { properties?: Record<string, unknown> }) => void;
  reconcile: (preFetched?: Promise<unknown[]>) => Promise<void>;
  dispose: () => void;
}

/** Reads the target agent from a task tool input; defaults to task. */
export function extractAgent(
  input: Record<string, unknown> | undefined,
): string {
  const raw = input?.subagent_type;
  return raw !== undefined ? String(raw) : "task";
}

/** Reads the model ID from task metadata; absent fields yield undefined. */
export function extractModel(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  if (!metadata) return undefined;
  const model = metadata.model;
  if (typeof model !== "object" || model === null) return undefined;
  const modelID = (model as Record<string, unknown>).modelID;
  return typeof modelID === "string" ? modelID : undefined;
}

function extractChildSession(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  const raw = metadata?.session_id ?? metadata?.sessionId;
  if (raw === undefined || raw === null) return undefined;
  const id = String(raw);
  return id === "" ? undefined : id;
}

/** Reads start and end times from task state; invalid values are dropped. */
export function extractTimes(state: Record<string, unknown>): {
  startedAt?: number;
  endedAt?: number;
} {
  const time = state.time;
  if (typeof time !== "object" || time === null) {
    return { startedAt: undefined, endedAt: undefined };
  }
  const raw = time as Record<string, unknown>;
  const start = raw.start;
  const end = raw.end;
  return {
    startedAt:
      typeof start === "number" && Number.isFinite(start) ? start : undefined,
    endedAt: typeof end === "number" && Number.isFinite(end) ? end : undefined,
  };
}

interface TitleFact {
  label: string;
  rank: number;
}

function titleFact(state: Record<string, unknown>, partId?: string): TitleFact {
  const title = state.title;
  if (typeof title === "string" && title.length > 0) {
    return { label: title, rank: 0 };
  }

  const input = state.input as Record<string, unknown> | undefined;

  const description = input?.description;
  if (typeof description === "string" && description.length > 0) {
    return { label: description, rank: 1 };
  }

  const prompt = input?.prompt;
  if (typeof prompt === "string" && prompt.length > 0) {
    return { label: prompt.slice(0, 40), rank: 2 };
  }

  if (partId) return { label: partId.slice(0, 8), rank: 3 };

  return { label: "", rank: 4 };
}

/** Picks the run label from task state; it falls back to the part ID. */
export function extractTitle(
  state: Record<string, unknown>,
  partId?: string,
): string {
  return titleFact(state, partId).label;
}

/** Reads context tokens from the latest assistant message, or undefined. */
export function extractContextTokens(
  messages: Record<string, unknown>[],
): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messages[i]?.info as Record<string, unknown> | undefined;
    if (info?.role !== "assistant") continue;
    const tokens = info.tokens as
      | { input?: unknown; cache?: { read?: unknown } }
      | undefined;
    if (!tokens) continue;
    const input = typeof tokens.input === "number" ? tokens.input : 0;
    const read = typeof tokens.cache?.read === "number" ? tokens.cache.read : 0;
    const sum = input + read;
    if (sum === 0) continue;
    return sum;
  }
  return undefined;
}

function terminalOutcome(
  state: Record<string, unknown>,
): "done" | "error" | "aborted" | undefined {
  const status = state.status;
  if (status === "completed") return "done";
  if (status !== "error") return undefined;
  const metadata = state.metadata as Record<string, unknown> | undefined;
  if (metadata?.interrupted === true) return "aborted";
  if (state.error === "Tool execution aborted") return "aborted";
  return "error";
}

/** Builds the subagent source; it polls child sessions until dispose. */
export function createSubagentSource(deps: SubagentSourceDeps): SubagentSource {
  const { runs, client, state: stateSlice, parentSessionId } = deps;

  const labelRanks = new Map<string, number>();
  const pollTimers = new Map<string, ReturnType<typeof setInterval>>();
  const pendingTokenFetches = new Set<string>();
  let disposed = false;

  async function readContextTokens(
    sessionId: string,
  ): Promise<number | undefined> {
    try {
      const res = await client.session.messages({
        sessionID: sessionId,
        limit: TOKEN_READ_MESSAGE_LIMIT,
      });
      const envelope = res as { error?: unknown; data?: unknown };
      if (envelope.error) return undefined;
      const raw = (envelope.data ?? res) as Record<string, unknown>[];
      if (!Array.isArray(raw)) return undefined;
      return extractContextTokens(raw);
    } catch {
      return undefined;
    }
  }

  function stopPolling(partId: string): void {
    const timer = pollTimers.get(partId);
    if (timer === undefined) return;
    clearInterval(timer);
    pollTimers.delete(partId);
  }

  function pollOnce(partId: string, childSession: string): void {
    if (pendingTokenFetches.has(partId)) return;
    try {
      if (runs.get(partId)?.status !== "running") {
        stopPolling(partId);
        return;
      }
      const sessionApi = (stateSlice as Record<string, unknown> | undefined)
        ?.session as Record<string, unknown> | undefined;
      if (typeof sessionApi?.get !== "function") return;
      const child = (
        sessionApi.get as (id: string) => Record<string, unknown> | undefined
      )(childSession);
      if (child === undefined) return;
      if (child.parentID !== parentSessionId) {
        stopPolling(partId);
        return;
      }

      pendingTokenFetches.add(partId);
      void readContextTokens(childSession)
        .then((tokens) => {
          if (tokens !== undefined) runs.update(partId, { tokens });
        })
        .finally(() => {
          pendingTokenFetches.delete(partId);
        });
    } catch (err) {
      log.warn({
        hook: "opencode-subagent",
        event: "sub_poll_error",
        sessionId: parentSessionId,
        error: String(err),
      });
    }
  }

  function ensurePolling(partId: string, childSession: string): void {
    if (disposed) return;
    if (pollTimers.has(partId)) return;
    if (runs.get(partId)?.status !== "running") return;
    pollTimers.set(
      partId,
      setInterval(() => pollOnce(partId, childSession), TOKEN_POLL_INTERVAL_MS),
    );
  }

  function finishWithFinalTokens(
    partId: string,
    childSession: string | undefined,
    outcome: "done" | "error" | "aborted",
    endedAt: number | undefined,
    error: string | undefined,
  ): void {
    stopPolling(partId);
    labelRanks.delete(partId);
    const finish = (tokens?: number): void => {
      runs.finish(partId, {
        status: outcome,
        ...(tokens !== undefined ? { tokens } : {}),
        ...(endedAt !== undefined ? { endedAt } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(childSession !== undefined ? { childSession } : {}),
      });
    };
    if (childSession === undefined) {
      finish();
      return;
    }
    void readContextTokens(childSession).then(finish, () => finish());
  }

  function applyLive(partId: string, state: Record<string, unknown>): void {
    const existing = runs.get(partId);
    if (existing !== undefined && TERMINAL_STATUSES.has(existing.status)) {
      return;
    }
    if (existing === undefined && state.status === "pending") return;

    const input = state.input as Record<string, unknown> | undefined;
    const metadata = state.metadata as Record<string, unknown> | undefined;
    const title = titleFact(state, partId);
    const childSession = extractChildSession(metadata);
    const { startedAt, endedAt } = extractTimes(state);

    const patch: UpdateRunPatch = {};
    const model = extractModel(metadata);
    if (model !== undefined) patch.model = model;
    if (childSession !== undefined) patch.childSession = childSession;
    if (existing !== undefined) {
      const rank = labelRanks.get(partId);
      if (title.label !== "" && (rank === undefined || title.rank < rank)) {
        patch.label = title.label;
        labelRanks.set(partId, title.rank);
      }
    }

    if (existing === undefined) {
      runs.start({
        id: partId,
        agent: extractAgent(input),
        parentSession: parentSessionId,
        label: title.label,
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(childSession !== undefined ? { childSession } : {}),
      });
      labelRanks.set(partId, title.rank);
    }
    if (Object.keys(patch).length > 0) runs.update(partId, patch);

    const outcome = terminalOutcome(state);
    if (outcome === undefined) {
      if (childSession !== undefined) ensurePolling(partId, childSession);
      return;
    }

    finishWithFinalTokens(
      partId,
      childSession ?? existing?.childSession,
      outcome,
      endedAt,
      outcome === "error" ? String(state.error ?? "") : undefined,
    );
  }

  function restoreTerminal(
    partId: string,
    state: Record<string, unknown>,
    outcome: "done" | "error" | "aborted",
  ): void {
    const input = state.input as Record<string, unknown> | undefined;
    const metadata = state.metadata as Record<string, unknown> | undefined;
    const childSession = extractChildSession(metadata);
    const model = extractModel(metadata);
    const { startedAt, endedAt } = extractTimes(state);
    const restore = (tokens?: number): void => {
      if (disposed || runs.get(partId) !== undefined) return;
      runs.restore({
        id: partId,
        agent: extractAgent(input),
        parentSession: parentSessionId,
        status: outcome,
        label: titleFact(state, partId).label,
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(endedAt !== undefined ? { endedAt } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(childSession !== undefined ? { childSession } : {}),
        ...(tokens !== undefined ? { tokens } : {}),
        ...(outcome === "error" ? { error: String(state.error ?? "") } : {}),
      });
    };
    if (childSession === undefined) {
      restore();
      return;
    }
    void readContextTokens(childSession).then(restore, () => restore());
  }

  function applyScanned(partId: string, state: Record<string, unknown>): void {
    const existing = runs.get(partId);
    if (existing === undefined) {
      const outcome = terminalOutcome(state);
      if (outcome !== undefined) {
        restoreTerminal(partId, state, outcome);
        return;
      }
      applyLive(partId, state);
      return;
    }
    if (TERMINAL_STATUSES.has(existing.status)) return;
    if (state.status === "pending") return;

    const metadata = state.metadata as Record<string, unknown> | undefined;
    const childSession = extractChildSession(metadata);
    const patch: UpdateRunPatch = {};
    if (existing.childSession === undefined && childSession !== undefined) {
      patch.childSession = childSession;
    }
    const model = extractModel(metadata);
    if (existing.model === undefined && model !== undefined) {
      patch.model = model;
    }
    const title = titleFact(state, partId);
    const knownRank = labelRanks.get(partId);
    if (
      title.label !== "" &&
      (knownRank === undefined ? !existing.label : title.rank < knownRank)
    ) {
      patch.label = title.label;
      labelRanks.set(partId, title.rank);
    }
    if (Object.keys(patch).length > 0) runs.update(partId, patch);

    const outcome = terminalOutcome(state);
    if (outcome === undefined) {
      if (childSession !== undefined) ensurePolling(partId, childSession);
      return;
    }
    const { endedAt } = extractTimes(state);
    finishWithFinalTokens(
      partId,
      childSession ?? existing.childSession,
      outcome,
      endedAt,
      outcome === "error" ? String(state.error ?? "") : undefined,
    );
  }

  function taskPartsFrom(
    messages: unknown[],
  ): Array<{ partId: string; state: Record<string, unknown> }> {
    const found: Array<{
      partId: string;
      state: Record<string, unknown>;
    }> = [];
    for (const raw of messages) {
      if (raw === null || typeof raw !== "object") continue;
      const entry = raw as { info?: unknown; parts?: unknown };
      if (typeof entry.info !== "object" || entry.info === null) continue;
      if (!Array.isArray(entry.parts)) continue;
      for (const partRaw of entry.parts) {
        const part = partRaw as Record<string, unknown> | null;
        if (part?.type !== "tool" || part.tool !== "task") continue;
        const state = part.state as Record<string, unknown> | undefined;
        const partId = part.id as string | undefined;
        if (state === undefined) continue;
        if (partId === undefined || partId === "") continue;
        found.push({ partId, state });
      }
    }
    return found;
  }

  async function reconcile(preFetched?: Promise<unknown[]>): Promise<void> {
    try {
      const history = await (preFetched ??
        deps.fetchSessionMessages(parentSessionId));
      if (disposed) return;
      const messages = Array.isArray(history) ? history : [];
      for (const { partId, state } of taskPartsFrom(messages)) {
        applyScanned(partId, state);
      }
    } catch (err) {
      log.warn({
        hook: "opencode-subagent",
        event: "sub_reconcile_error",
        sessionId: parentSessionId,
        error: String(err),
      });
    }
  }

  function onChildSessionSettled(event: {
    properties?: Record<string, unknown>;
  }): void {
    const sessionId = event?.properties?.sessionID;
    if (typeof sessionId !== "string" || sessionId === parentSessionId) return;
    void reconcile();
  }

  function onToolPartUpdated(event: {
    properties?: Record<string, unknown>;
  }): void {
    if (event?.properties?.sessionID !== parentSessionId) return;
    const part = event?.properties?.part as Record<string, unknown> | undefined;
    if (part?.type !== "tool" || part?.tool !== "task") return;
    const state = part.state as Record<string, unknown> | undefined;
    if (state === undefined) return;
    const partId = part.id as string | undefined;
    if (partId === undefined || partId === "") return;
    applyLive(partId, state);
  }

  function dispose(): void {
    disposed = true;
    for (const timer of pollTimers.values()) clearInterval(timer);
    pollTimers.clear();
    pendingTokenFetches.clear();
    labelRanks.clear();
  }

  return {
    onToolPartUpdated,
    onSessionIdle: onChildSessionSettled,
    onSessionError: onChildSessionSettled,
    reconcile,
    dispose,
  };
}
