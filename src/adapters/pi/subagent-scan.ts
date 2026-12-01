import {
  closeSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type RunRegistry,
  type RunStatus,
  TERMINAL_STATUSES,
} from "../../core/subagent/registry.js";
import { log } from "../../utils/logger.js";
import { projectMessageText } from "./run-facts.js";

/** One session history line; only `message` lines carry content. */
export interface PiHistoryEntry {
  type: string;
  message?: unknown;
}

interface PiToolCallBlock {
  type?: string;
  id?: unknown;
  name?: unknown;
  arguments?: unknown;
}

interface PiToolResultMessage {
  role?: string;
  toolCallId?: unknown;
  toolName?: unknown;
  content?: unknown;
  isError?: boolean;
  timestamp?: unknown;
  details?: unknown;
}

interface PiAssistantMessage {
  role?: string;
  content?: unknown;
  timestamp?: unknown;
}

/** Run recovered from history; a missing tool result reads as aborted. */
export interface ScannedRun {
  id: string;
  agent: string;
  parentSession: string;
  label?: string;
  status: TerminalStatus;
  startedAt: number;
  endedAt: number;
  error?: string;
  childSession?: string;
  sessionPath?: string;
}

function asMillis(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function callFacts(raw: unknown): { agent: string; label?: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { agent: "task" };
  }
  const args = raw as Record<string, unknown>;
  const agent = args.agent;
  const agentName = typeof agent === "string" && agent.length > 0 ? agent : "";
  const description = args.description;
  return {
    agent: agentName.length > 0 ? agentName : "task",
    ...(typeof description === "string" && description.length > 0
      ? { label: description }
      : {}),
  };
}

type TerminalStatus = "done" | "error" | "aborted";

function detailsOutcome(raw: unknown): TerminalStatus | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const outcome = (raw as Record<string, unknown>).outcome;
  return typeof outcome === "string" &&
    TERMINAL_STATUSES.has(outcome as RunStatus)
    ? (outcome as TerminalStatus)
    : undefined;
}

const TAIL_WINDOW_BYTES = 64 * 1024;

interface StopReasonProbe {
  found: boolean;
  stopReason?: string;
}

function scanForStopReason(
  text: string,
  skipFirstLine: boolean,
): StopReasonProbe {
  const lines = text.split("\n");
  const start = skipFirstLine ? 1 : 0;
  for (let i = lines.length - 1; i >= start; i--) {
    const trimmed = lines[i]?.trim();
    if (trimmed === undefined || trimmed.length === 0) continue;
    try {
      const raw = JSON.parse(trimmed) as {
        message?: { role?: unknown; stopReason?: unknown };
      };
      const message = raw?.message;
      if (
        message === null ||
        typeof message !== "object" ||
        message.role !== "assistant"
      ) {
        continue;
      }
      return {
        found: true,
        ...(typeof message.stopReason === "string"
          ? { stopReason: message.stopReason }
          : {}),
      };
    } catch {}
  }
  return { found: false };
}

function tailWindow(path: string):
  | {
      text: string;
      complete: boolean;
    }
  | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return undefined;
  }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_WINDOW_BYTES);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = readSync(
        fd,
        buffer,
        offset,
        length - offset,
        start + offset,
      );
      if (read <= 0) break;
      offset += read;
    }
    return { text: buffer.toString("utf-8", 0, offset), complete: start === 0 };
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function lastAssistantStopReason(path: string): string | undefined {
  const window = tailWindow(path);
  if (window === undefined) return undefined;
  const probe = scanForStopReason(window.text, !window.complete);
  if (probe.found || window.complete) return probe.stopReason;
  try {
    return scanForStopReason(readFileSync(path, "utf-8"), false).stopReason;
  } catch {
    return undefined;
  }
}

function terminalStatus(
  details: unknown,
  sessionPath: string | undefined,
  isError: boolean,
): TerminalStatus {
  const outcome = detailsOutcome(details);
  if (outcome !== undefined) return outcome;
  if (sessionPath !== undefined && sessionPath.length > 0) {
    if (lastAssistantStopReason(sessionPath) === "aborted") return "aborted";
  }
  return isError ? "error" : "done";
}

function detailsFacts(raw: unknown): {
  childSession?: string;
  sessionPath?: string;
} {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const childSession = obj.childSession;
  const sessionPath = obj.sessionPath;
  return {
    ...(typeof childSession === "string" && childSession.length > 0
      ? { childSession }
      : {}),
    ...(typeof sessionPath === "string" && sessionPath.length > 0
      ? { sessionPath }
      : {}),
  };
}

/** Pairs `subagent` calls with their results, in call order. */
export function extractSubagentRuns(
  entries: PiHistoryEntry[],
  parentSession: string,
): ScannedRun[] {
  const results = new Map<string, PiToolResultMessage>();
  for (const entry of entries) {
    const message = entry?.message;
    if (message === null || typeof message !== "object") continue;
    const msg = message as PiToolResultMessage;
    if (msg.role !== "toolResult") continue;
    if (typeof msg.toolCallId === "string" && msg.toolCallId.length > 0) {
      results.set(msg.toolCallId, msg);
    }
  }

  const runs: ScannedRun[] = [];
  for (const entry of entries) {
    const message = entry?.message;
    if (message === null || typeof message !== "object") continue;
    const msg = message as PiAssistantMessage;
    if (msg.role !== "assistant") continue;
    const content = msg.content;
    if (!Array.isArray(content)) continue;

    for (const blockRaw of content) {
      if (blockRaw === null || typeof blockRaw !== "object") continue;
      const block = blockRaw as PiToolCallBlock;
      if (block.type !== "toolCall") continue;
      if (block.name !== "subagent") continue;
      const callId = block.id;
      if (typeof callId !== "string" || callId.length === 0) continue;

      const fallback = asMillis(msg.timestamp) ?? Date.now();
      const { agent, label } = callFacts(block.arguments);
      const result = results.get(callId);
      if (result === undefined) {
        runs.push({
          id: callId,
          agent,
          parentSession,
          status: "aborted",
          startedAt: fallback,
          endedAt: fallback,
          ...(label !== undefined ? { label } : {}),
        });
        continue;
      }

      const isError = result.isError === true;
      const text = projectMessageText(result.content);
      const { childSession, sessionPath } = detailsFacts(result.details);
      runs.push({
        id: callId,
        agent,
        parentSession,
        status: terminalStatus(result.details, sessionPath, isError),
        startedAt: fallback,
        endedAt: asMillis(result.timestamp) ?? fallback,
        ...(label !== undefined ? { label } : {}),
        ...(childSession !== undefined ? { childSession } : {}),
        ...(sessionPath !== undefined ? { sessionPath } : {}),
        ...(isError ? { error: text } : {}),
      });
    }
  }
  return runs;
}

/** Overrides of the session root and the file access the index uses. */
export interface RebuildOptions {
  sessionsRoot?: string;
  indexIO?: SessionIndexIO;
}

/** Restores runs from nested session files; returns how many it wrote. */
export function rebuildSubagentRuns(
  entries: PiHistoryEntry[],
  parentSession: string,
  runs: RunRegistry,
  options?: RebuildOptions,
): number {
  const sessionsRoot = options?.sessionsRoot;
  const visited = new Set<string>([parentSession]);
  const pathIndex = new SessionPathIndex(sessionsRoot, options?.indexIO);
  return rebuildLevel(entries, parentSession, runs, visited, pathIndex);
}

/** File access of the path index; tests replace it. */
export interface SessionIndexIO {
  readdirSync(dir: string): string[];
  readFileSync(path: string, encoding: "utf-8"): string;
}

function headerSessionId(text: string): string | undefined {
  const firstLine = text.split("\n", 1)[0] ?? "";
  if (firstLine.length === 0) return undefined;
  try {
    const header = JSON.parse(firstLine) as { id?: unknown };
    return typeof header.id === "string" && header.id.length > 0
      ? header.id
      : undefined;
  } catch {
    return undefined;
  }
}

/** Maps child session ids to session files; the scan runs once, lazily. */
export class SessionPathIndex {
  private readonly root: string | undefined;
  private readonly io: SessionIndexIO;
  private map: Map<string, string> | undefined;

  constructor(root: string | undefined, io?: SessionIndexIO) {
    this.root = root;
    this.io = io ?? { readdirSync, readFileSync };
  }

  lookup(childSession: string): string | undefined {
    if (this.map === undefined) {
      this.map = this.build();
    }
    return this.map.get(childSession);
  }

  private build(): Map<string, string> {
    const root = this.root ?? defaultSessionsRoot();
    const index = new Map<string, string>();
    let cwdDirs: string[];
    try {
      cwdDirs = this.io.readdirSync(root);
    } catch {
      return index;
    }
    for (const cwdDir of cwdDirs) {
      const dir = join(root, cwdDir);
      let files: string[];
      try {
        files = this.io.readdirSync(dir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".jsonl")) continue;
        const path = join(dir, file);
        try {
          const id = headerSessionId(this.io.readFileSync(path, "utf-8"));
          if (id !== undefined) {
            if (!index.has(id)) index.set(id, path);
          }
        } catch {}
      }
    }
    return index;
  }
}

function rebuildLevel(
  entries: PiHistoryEntry[],
  parentSession: string,
  runs: RunRegistry,
  visited: Set<string>,
  pathIndex: SessionPathIndex,
): number {
  const scannedRuns = extractSubagentRuns(entries, parentSession);
  let written = 0;
  for (const scanned of scannedRuns) {
    const nestedPath = resolveNestedPath(scanned, pathIndex);
    const nested =
      nestedPath === undefined ? undefined : readSessionFile(nestedPath);
    const childSession =
      scanned.childSession !== undefined
        ? scanned.childSession
        : nested?.sessionId;
    if (
      runs.restore({
        id: scanned.id,
        agent: scanned.agent,
        parentSession,
        status: scanned.status,
        startedAt: scanned.startedAt,
        endedAt: scanned.endedAt,
        ...(scanned.label !== undefined ? { label: scanned.label } : {}),
        ...(scanned.error !== undefined ? { error: scanned.error } : {}),
        ...(childSession !== undefined ? { childSession } : {}),
        ...(scanned.sessionPath !== undefined
          ? { sessionPath: scanned.sessionPath }
          : {}),
      })
    ) {
      written += 1;
    }

    if (nestedPath === undefined) continue;
    if (nested === undefined) {
      log.warn({
        hook: "subagent-scan",
        event: "nested_session_unreadable",
        sessionId: parentSession,
        callId: scanned.id,
        runId: scanned.id,
        sessionPath: scanned.sessionPath ?? nestedPath,
      });
      continue;
    }
    const nestedParent = childSession !== undefined ? childSession : scanned.id;
    if (visited.has(nestedParent)) {
      log.warn({
        hook: "subagent-scan",
        event: "nested_session_cycle",
        sessionId: parentSession,
        callId: scanned.id,
        runId: scanned.id,
        childSession: nestedParent,
        sessionPath: scanned.sessionPath ?? nestedPath,
      });
      continue;
    }
    visited.add(nestedParent);
    written += rebuildLevel(
      nested.entries,
      nestedParent,
      runs,
      visited,
      pathIndex,
    );
  }
  return written;
}

function resolveNestedPath(
  scanned: ScannedRun,
  pathIndex: SessionPathIndex,
): string | undefined {
  if (scanned.sessionPath !== undefined && scanned.sessionPath.length > 0) {
    return scanned.sessionPath;
  }
  if (scanned.childSession === undefined) return undefined;
  return pathIndex.lookup(scanned.childSession);
}

function defaultSessionsRoot(): string {
  const envDir = process.env.ZOO_PI_DATA_DIR;
  const dataDir =
    envDir !== undefined && envDir.length > 0
      ? envDir
      : join(homedir(), ".pi", "agent");
  return join(dataDir, "sessions");
}

interface NestedSession {
  sessionId?: string;
  entries: PiHistoryEntry[];
}

function readSessionFile(path: string): NestedSession | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch {
    return undefined;
  }
  const sessionId = headerSessionId(text);
  const entries: PiHistoryEntry[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const raw = JSON.parse(trimmed) as {
        type?: unknown;
        message?: unknown;
      };
      if (raw?.type === "message") {
        entries.push({ type: "message", message: raw.message });
      }
    } catch {}
  }
  return sessionId !== undefined ? { sessionId, entries } : { entries };
}

/** Working directory of a session header; undefined when unreadable. */
export function readSessionCwd(path: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch {
    return undefined;
  }
  const firstLine = text.split("\n", 1)[0] ?? "";
  try {
    const header = JSON.parse(firstLine) as { cwd?: unknown };
    if (typeof header.cwd === "string" && header.cwd.length > 0) {
      return header.cwd;
    }
  } catch {}
  return undefined;
}
