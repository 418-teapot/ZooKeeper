import {
  type RunRegistry,
  TERMINAL_STATUSES,
} from "../../core/subagent/registry.js";
import type { ZooRpcSubagentItem } from "./rpc.js";

type JobStatus = "running" | "completed" | "error" | "cancelled";

interface TrackedSubagent {
  id: string;
  runKey: string;
  parentSessionID: string;
  childSessionID: string;
  agent: string;
  description: string;
  status: JobStatus;
  startedAt: number;
  completedAt?: number;
  tokensInput?: number;
  tokensOutput?: number;
  tokensReasoning?: number;
  tokensCacheRead?: number;
  tokensCacheWrite?: number;
}

/** Dependencies required to build the V2 event-driven subagent tracker. */
export interface OpenCodeSubagentTrackerDeps {
  runs: Pick<RunRegistry, "start" | "update" | "finish" | "get">;
  onStateChange?: (sessionID: string, reason: string) => void;
}

/** Server-side V2 subagent tracker driven by host job and step events. */
export interface OpenCodeSubagentTracker {
  handleEvent(event: unknown): void;
  listForSession(parentSessionID: string): ZooRpcSubagentItem[];
  clearSession(sessionID: string): void;
}

const TERMINAL_JOB_STATUSES: ReadonlySet<JobStatus> = new Set([
  "completed",
  "error",
  "cancelled",
]);

function isJobStatus(value: unknown): value is JobStatus {
  return (
    value === "running" ||
    value === "completed" ||
    value === "error" ||
    value === "cancelled"
  );
}

function toRunStatus(status: Exclude<JobStatus, "running">) {
  if (status === "completed") return "done" as const;
  if (status === "cancelled") return "aborted" as const;
  return "error" as const;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function readTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function toRpcItem(record: TrackedSubagent): ZooRpcSubagentItem {
  return {
    id: record.id,
    childSessionID: record.childSessionID,
    agent: record.agent,
    description: record.description,
    status: record.status,
    startedAt: record.startedAt,
    ...(record.completedAt !== undefined
      ? { completedAt: record.completedAt }
      : {}),
    ...(record.tokensInput !== undefined
      ? { tokensInput: record.tokensInput }
      : {}),
    ...(record.tokensOutput !== undefined
      ? { tokensOutput: record.tokensOutput }
      : {}),
    ...(record.tokensCacheRead !== undefined
      ? { tokensCacheRead: record.tokensCacheRead }
      : {}),
    ...(record.tokensCacheWrite !== undefined
      ? { tokensCacheWrite: record.tokensCacheWrite }
      : {}),
  };
}

/** Builds the V2 event-driven subagent tracker for OpenCode server hooks. */
export function createOpenCodeSubagentTracker(
  deps: OpenCodeSubagentTrackerDeps,
): OpenCodeSubagentTracker {
  const { runs, onStateChange } = deps;
  const byChildSession = new Map<string, TrackedSubagent>();

  function handleJobUpdated(data: Record<string, unknown>): void {
    const info = data.info as Record<string, unknown> | undefined;
    if (!info || typeof info !== "object" || info.kind !== "subagent") {
      return;
    }

    const id = readNonEmptyString(info.id);
    const parentSessionID = readNonEmptyString(info.sessionID);
    const childSessionID = readNonEmptyString(info.childSessionID);
    const agent = readNonEmptyString(info.agent);
    if (
      !id ||
      !parentSessionID ||
      !childSessionID ||
      !agent ||
      !isJobStatus(info.status)
    ) {
      return;
    }

    const rawDescription =
      typeof info.description === "string"
        ? info.description
        : typeof info.title === "string"
          ? info.title
          : "";
    const time = info.time as Record<string, unknown> | undefined;
    const existing = byChildSession.get(childSessionID);
    const startedAt =
      readFiniteNumber(time?.started) ?? existing?.startedAt ?? Date.now();
    const completedAt = readFiniteNumber(time?.completed);

    const wasTerminal =
      existing !== undefined && TERMINAL_JOB_STATUSES.has(existing.status);
    if (wasTerminal && startedAt <= existing.startedAt) {
      return;
    }

    const isNewRound = !existing || wasTerminal;
    const runKey = isNewRound
      ? runs.get(id) !== undefined
        ? `${id}:${startedAt}`
        : id
      : existing.runKey;

    const record: TrackedSubagent = isNewRound
      ? {
          id,
          runKey,
          parentSessionID,
          childSessionID,
          agent,
          description:
            rawDescription.length > 0
              ? rawDescription
              : (existing?.description ?? ""),
          status: info.status,
          startedAt,
        }
      : existing;

    record.agent = agent;
    if (rawDescription.length > 0) {
      record.description = rawDescription;
    }
    record.status = info.status;
    record.startedAt = startedAt;
    if (completedAt !== undefined) {
      record.completedAt = completedAt;
    }
    byChildSession.set(childSessionID, record);

    const runSnapshot = runs.get(record.runKey);
    if (!runSnapshot) {
      runs.start({
        id: record.runKey,
        agent,
        parentSession: parentSessionID,
        ...(record.description ? { label: record.description } : {}),
        startedAt,
        childSession: childSessionID,
      });
      if (info.status !== "running") {
        runs.finish(record.runKey, {
          status: toRunStatus(info.status),
          ...(completedAt !== undefined ? { endedAt: completedAt } : {}),
        });
      }
    } else if (!TERMINAL_STATUSES.has(runSnapshot.status)) {
      if (info.status === "running") {
        runs.update(record.runKey, {
          ...(record.description ? { label: record.description } : {}),
          childSession: childSessionID,
        });
      } else {
        runs.finish(record.runKey, {
          status: toRunStatus(info.status),
          ...(record.description ? { label: record.description } : {}),
          childSession: childSessionID,
          ...(completedAt !== undefined ? { endedAt: completedAt } : {}),
        });
      }
    }

    onStateChange?.(parentSessionID, "subagent");
  }

  function handleStepEnded(data: Record<string, unknown>): void {
    const childSessionID = readNonEmptyString(data.sessionID);
    if (!childSessionID) return;
    const record = byChildSession.get(childSessionID);
    if (!record) return;

    const tokens = data.tokens as Record<string, unknown> | undefined;
    if (!tokens || typeof tokens !== "object") return;

    const cache = tokens.cache as Record<string, unknown> | undefined;
    const input = readTokenCount(tokens.input);
    const output = readTokenCount(tokens.output);
    const reasoning = readTokenCount(tokens.reasoning);
    const cacheRead = readTokenCount(cache?.read);
    const cacheWrite = readTokenCount(cache?.write);

    record.tokensInput = (record.tokensInput ?? 0) + input;
    record.tokensOutput = (record.tokensOutput ?? 0) + output;
    record.tokensReasoning = (record.tokensReasoning ?? 0) + reasoning;
    record.tokensCacheRead = (record.tokensCacheRead ?? 0) + cacheRead;
    record.tokensCacheWrite = (record.tokensCacheWrite ?? 0) + cacheWrite;

    const totalTokens =
      record.tokensInput +
      record.tokensOutput +
      record.tokensReasoning +
      record.tokensCacheRead +
      record.tokensCacheWrite;

    runs.update(record.runKey, { tokens: totalTokens });
    onStateChange?.(record.parentSessionID, "subagent_tokens");
  }

  return {
    handleEvent(event: unknown): void {
      if (!event || typeof event !== "object") return;
      const raw = event as { type?: unknown; data?: unknown };
      if (!raw.data || typeof raw.data !== "object") return;
      const data = raw.data as Record<string, unknown>;

      if (raw.type === "experimental.job.updated") {
        handleJobUpdated(data);
      } else if (raw.type === "session.step.ended") {
        handleStepEnded(data);
      }
    },

    listForSession(parentSessionID: string): ZooRpcSubagentItem[] {
      const items: TrackedSubagent[] = [];
      for (const record of byChildSession.values()) {
        if (record.parentSessionID === parentSessionID) {
          items.push(record);
        }
      }
      items.sort((a, b) =>
        a.startedAt !== b.startedAt
          ? a.startedAt - b.startedAt
          : a.id.localeCompare(b.id),
      );
      return items.map(toRpcItem);
    },

    clearSession(sessionID: string): void {
      for (const [childSessionID, record] of byChildSession.entries()) {
        if (record.parentSessionID === sessionID) {
          byChildSession.delete(childSessionID);
        }
      }
    },
  };
}
