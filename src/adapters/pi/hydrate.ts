import { readFile } from "node:fs/promises";
import {
  parseSessionEntries,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import {
  createRunLog,
  type RunFact,
  type RunLog,
} from "../../core/subagent/run-log.js";
import {
  messageEndFact,
  projectToolCalls,
  toolEndFact,
  toolStartFact,
  userMessageFact,
} from "./run-facts.js";

/** Reads a session file as text. */
export type SessionFileReader = (path: string) => Promise<string>;

/** Hydration state of one subagent run. */
export type HydrationState =
  | { kind: "missing" }
  | { kind: "pending" }
  | { kind: "ready"; log: RunLog }
  | { kind: "failed" };

const defaultReader: SessionFileReader = (path) => readFile(path, "utf-8");

const SETTLED_CAPACITY = 8;

const settled = new Map<string, RunLog | null>();
const inflight = new Map<string, Promise<void>>();

function cacheSettled(toolCallId: string, log: RunLog | null): void {
  settled.set(toolCallId, log);
  if (settled.size > SETTLED_CAPACITY) {
    const oldest = settled.keys().next().value;
    if (oldest !== undefined) settled.delete(oldest);
  }
}

/** Projects pi session context messages into run facts. */
export function factsFromContextMessages(
  messages: readonly unknown[],
): RunFact[] {
  const facts: RunFact[] = [];
  for (const raw of messages) {
    if (raw === null || typeof raw !== "object") continue;
    const message = raw as {
      role?: unknown;
      content?: unknown;
      timestamp?: unknown;
      usage?: unknown;
      toolCallId?: unknown;
      toolName?: unknown;
      isError?: unknown;
    };
    const stamp = message.timestamp;
    const at =
      typeof stamp === "number" && Number.isFinite(stamp) ? stamp : Date.now();
    if (message.role === "user") {
      const fact = userMessageFact(message.content, at);
      if (fact !== undefined) facts.push(fact);
    } else if (message.role === "assistant") {
      facts.push(messageEndFact(message.content, message.usage, at));
      for (const block of projectToolCalls(message.content)) {
        facts.push(toolStartFact(block, at));
      }
    } else if (message.role === "toolResult") {
      facts.push(
        toolEndFact(
          {
            toolCallId:
              typeof message.toolCallId === "string"
                ? message.toolCallId
                : undefined,
            toolName:
              typeof message.toolName === "string" ? message.toolName : "tool",
            content: message.content,
            isError: message.isError === true,
          },
          at,
        ),
      );
    }
  }
  return facts;
}

function contextMessagesFromText(text: string): unknown[] {
  const messages: unknown[] = [];
  for (const entry of parseSessionEntries(text)) {
    if (entry.type === "session") continue;
    messages.push(...sessionEntryToContextMessages(entry));
  }
  return messages;
}

/** Rebuilds a run log from a session file; unreadable files yield none. */
export async function loadRunLog(
  sessionPath: string,
  read: SessionFileReader = defaultReader,
): Promise<RunLog | undefined> {
  try {
    const text = await read(sessionPath);
    const messages = contextMessagesFromText(text);
    const log = createRunLog();
    for (const fact of factsFromContextMessages(messages)) {
      log.append(fact);
    }
    return log;
  } catch {
    return undefined;
  }
}

/** Reads the cached hydration state of a run. */
export function hydrationState(toolCallId: string): HydrationState {
  if (inflight.has(toolCallId)) return { kind: "pending" };
  const hit = settled.get(toolCallId);
  if (hit === undefined && !settled.has(toolCallId)) return { kind: "missing" };
  return hit === null || hit === undefined
    ? { kind: "failed" }
    : { kind: "ready", log: hit };
}

/** Starts a background hydration for a run; existing entries are kept. */
export function beginHydration(
  toolCallId: string,
  sessionPath: string,
  onSettled?: () => void,
  load: (path: string) => Promise<RunLog | undefined> = loadRunLog,
): void {
  if (settled.has(toolCallId) || inflight.has(toolCallId)) return;
  const task = load(sessionPath).then(
    (log) => {
      inflight.delete(toolCallId);
      cacheSettled(toolCallId, log ?? null);
      onSettled?.();
    },
    () => {
      inflight.delete(toolCallId);
      cacheSettled(toolCallId, null);
      onSettled?.();
    },
  );
  inflight.set(toolCallId, task);
}

/** Waits for an in-flight hydration of a run. */
export async function waitForHydration(toolCallId: string): Promise<void> {
  const task = inflight.get(toolCallId);
  if (task !== undefined) await task;
}

/** Clears every cached and in-flight hydration. */
export function resetHydration(): void {
  settled.clear();
  inflight.clear();
}
