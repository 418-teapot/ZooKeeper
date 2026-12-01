import { log } from "../../utils/logger.js";

/** Visible assistant output. */
export interface TextPart {
  type: "text";
  text: string;
}

/** Reasoning segment that rendering may hide. */
export interface ThinkingPart {
  type: "thinking";
  thinking: string;
}

/** One segment of assistant output. */
export type MessagePart = TextPart | ThinkingPart;

/** Token accounting reported for one assistant message. */
export interface Usage {
  input?: number;
  output?: number;
  cacheRead?: number;
  totalTokens?: number;
}

/** Prompt size of one message: input tokens plus cache reads. */
export function contextTokens(usage: Usage | undefined): number | undefined {
  if (usage === undefined) return undefined;
  const input = usage.input ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const prompt = input + cacheRead;
  if (!Number.isFinite(prompt) || prompt <= 0) return undefined;
  return prompt;
}

interface FactBase {
  at: number;
}

/** Tool invocation with its arguments. */
export interface ToolStartFact extends FactBase {
  type: "tool_start";
  toolCallId?: string;
  toolName: string;
  args: Record<string, unknown>;
}

/** Tool completion with output text and an error flag. */
export interface ToolEndFact extends FactBase {
  type: "tool_end";
  toolCallId?: string;
  toolName: string;
  content: TextPart[];
  isError: boolean;
}

/** Prompt text handed to the child. */
export interface UserMessageFact extends FactBase {
  type: "user_message";
  text: string;
}

/** Settled assistant message with optional token usage. */
export interface MessageEndFact extends FactBase {
  type: "message_end";
  content: MessagePart[];
  usage?: Usage;
}

/** Anything a run records, in append order. */
export type RunFact =
  | UserMessageFact
  | ToolStartFact
  | ToolEndFact
  | MessageEndFact;

/** Subscriber payload: a recorded fact or current partial output. */
export type LogEvent =
  | { kind: "fact"; fact: RunFact }
  | { kind: "partial"; parts: readonly MessagePart[] };

/** Callback for each event; listener errors are logged once and dropped. */
export type RunLogListener = (event: LogEvent, log: RunLog) => void;

/** Callback for recorded facts, ignoring partial output. */
export type RunFactListener = (fact: RunFact, log: RunLog) => void;

function partBody(part: MessagePart): string {
  return part.type === "text" ? part.text : part.thinking;
}

function samePartial(
  a: readonly MessagePart[],
  b: readonly MessagePart[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (part, i) => part.type === b[i].type && partBody(part) === partBody(b[i]),
  );
}

const NO_PARTIAL: readonly MessagePart[] = [];

/** Ordered record of one run's facts with subscribers. */
export class RunLog {
  private readonly entries: RunFact[] = [];
  private readonly listeners = new Set<RunLogListener>();
  private partialParts: readonly MessagePart[] = NO_PARTIAL;
  private reportedListenerError = false;
  private dispatching = false;
  private readonly queuedEvents: LogEvent[] = [];

  append(fact: RunFact): RunFact {
    this.entries.push(fact);
    const events: LogEvent[] = [];
    if (this.partialParts !== NO_PARTIAL) {
      this.partialParts = NO_PARTIAL;
      events.push({ kind: "partial", parts: NO_PARTIAL });
    }
    events.push({ kind: "fact", fact });
    this.dispatch(events);
    return fact;
  }

  private dispatch(events: readonly LogEvent[]): void {
    for (const event of events) this.queuedEvents.push(event);
    if (this.dispatching) return;
    this.dispatching = true;
    try {
      while (this.queuedEvents.length > 0) {
        const event = this.queuedEvents.shift();
        if (event === undefined) break;
        for (const listener of this.listeners) {
          try {
            listener(event, this);
          } catch (error) {
            this.reportListenerError(error);
          }
        }
      }
    } finally {
      this.dispatching = false;
      this.queuedEvents.length = 0;
    }
  }

  private reportListenerError(error: unknown): void {
    if (this.reportedListenerError) return;
    this.reportedListenerError = true;
    const message = error instanceof Error ? error.message : String(error);
    log.warn({ hook: "run-log", event: "listener_threw", message });
  }

  appendUserMessage(text: string, at: number = Date.now()): UserMessageFact {
    const fact: UserMessageFact = { type: "user_message", at, text };
    return this.append(fact) as UserMessageFact;
  }

  appendToolStart(
    toolName: string,
    args: Record<string, unknown>,
    at: number = Date.now(),
    toolCallId?: string,
  ): ToolStartFact {
    const fact: ToolStartFact = {
      type: "tool_start",
      at,
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      toolName,
      args,
    };
    return this.append(fact) as ToolStartFact;
  }

  appendToolEnd(
    toolName: string,
    content: TextPart[],
    isError: boolean,
    at: number = Date.now(),
    toolCallId?: string,
  ): ToolEndFact {
    const fact: ToolEndFact = {
      type: "tool_end",
      at,
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      toolName,
      content,
      isError,
    };
    return this.append(fact) as ToolEndFact;
  }

  appendMessage(
    content: MessagePart[],
    usage?: Usage,
    at: number = Date.now(),
  ): MessageEndFact {
    const fact: MessageEndFact = {
      type: "message_end",
      at,
      content,
      ...(usage !== undefined ? { usage } : {}),
    };
    return this.append(fact) as MessageEndFact;
  }

  facts(): readonly RunFact[] {
    return this.entries;
  }

  get size(): number {
    return this.entries.length;
  }

  subscribe(listener: RunLogListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onFact(listener: RunFactListener): () => void {
    const filtered: RunLogListener = (event, source) => {
      if (event.kind === "fact") listener(event.fact, source);
    };
    return this.subscribe(filtered);
  }

  partial(): readonly MessagePart[] {
    return this.partialParts;
  }

  setPartial(parts: readonly MessagePart[]): void {
    const next = parts.filter((part) => partBody(part).trim().length > 0);
    if (samePartial(next, this.partialParts)) return;
    this.partialParts = next.length > 0 ? next : NO_PARTIAL;
    this.dispatch([{ kind: "partial", parts: this.partialParts }]);
  }
}

/** Create an empty run log. */
export function createRunLog(): RunLog {
  return new RunLog();
}
