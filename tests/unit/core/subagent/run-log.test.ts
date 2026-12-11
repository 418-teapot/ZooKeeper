import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  contextTokens,
  createRunLog,
  type LogEvent,
  type MessagePart,
  type RunFact,
  RunLog,
  type TextPart,
  type ThinkingPart,
} from "../../../../src/core/subagent/run-log.js";
import {
  _getBufferForTesting,
  _resetForTesting as _resetLoggerForTesting,
  initLogger,
} from "../../../../src/utils/logger.js";

afterEach(() => {
  _resetLoggerForTesting();
});

describe("run-log — append keeps facts verbatim", () => {
  it("stores a full untruncated bash command in the tool-start args", () => {
    const log = createRunLog();
    const command = `echo ${"x".repeat(5000)}`;
    log.appendToolStart("bash", { command }, 10);
    const [fact] = log.facts();
    assert.equal(fact?.type, "tool_start");
    if (fact?.type !== "tool_start") return;
    assert.equal(fact.toolName, "bash");
    assert.equal(fact.args.command, command, "args must not be truncated");
    assert.equal(fact.at, 10);
  });

  it("stores the full untruncated tool result content", () => {
    const log = createRunLog();
    const text = "line\n".repeat(2000);
    log.appendToolEnd("read", [{ type: "text", text }], false, 20, "call-1");
    const fact = log.facts()[0];
    assert.equal(fact?.type, "tool_end");
    if (fact?.type !== "tool_end") return;
    assert.equal(fact.content[0]?.text, text, "result must not be truncated");
    assert.equal(fact.isError, false);
    assert.equal(fact.toolCallId, "call-1");
  });

  it("marks a failed tool end with isError", () => {
    const log = createRunLog();
    log.appendToolEnd("bash", [{ type: "text", text: "boom" }], true, 21);
    const fact = log.facts()[0];
    assert.equal(fact?.type, "tool_end");
    if (fact?.type !== "tool_end") return;
    assert.equal(fact.isError, true);
  });

  it("stores all content parts and the usage of a completed message", () => {
    const log = createRunLog();
    const text = "the whole answer, uncapped ".repeat(100);
    log.appendMessage(
      [
        { type: "thinking", thinking: "reasoning kept verbatim" },
        { type: "text", text },
      ],
      { input: 10, output: 20, cacheRead: 5, totalTokens: 35 },
      30,
    );
    const fact = log.facts()[0];
    assert.equal(fact?.type, "message_end");
    if (fact?.type !== "message_end") return;
    assert.equal(fact.content.length, 2);
    assert.equal(fact.content[1]?.type, "text");
    if (fact.content[1]?.type !== "text") return;
    assert.equal(fact.content[1].text, text, "message text must not be capped");
    assert.deepEqual(fact.usage, {
      input: 10,
      output: 20,
      cacheRead: 5,
      totalTokens: 35,
    });
  });

  it("stores the delegation prompt verbatim as a user-message fact", () => {
    const log = createRunLog();
    const prompt = `SUMMARY: ${"y".repeat(5000)}\n\nACCEPTANCE:\n1. works`;
    log.appendUserMessage(prompt, 5);
    const fact = log.facts()[0];
    assert.equal(fact?.type, "user_message");
    if (fact?.type !== "user_message") return;
    assert.equal(fact.text, prompt, "the instruction must not be truncated");
    assert.equal(fact.at, 5);
    assert.deepEqual(Object.keys(fact).sort(), ["at", "text", "type"]);
  });

  it("defaults a user-message fact's timestamp to the current clock", () => {
    const log = createRunLog();
    const before = Date.now();
    const fact = log.appendUserMessage("do the work");
    assert.ok(fact.at >= before && fact.at <= Date.now());
  });

  it("omits the usage field entirely when the provider reported none", () => {
    const log = createRunLog();
    log.appendMessage([{ type: "text", text: "hi" }], undefined, 1);
    const fact = log.facts()[0];
    assert.ok(fact?.type === "message_end");
    assert.equal("usage" in fact, false);
  });
});

describe("run-log — ordering and size", () => {
  it("keeps facts in append order across all four kinds", () => {
    const log = createRunLog();
    log.appendUserMessage("the instruction", 0);
    log.appendToolStart("bash", { command: "a" }, 1);
    log.appendMessage([{ type: "text", text: "think" }], undefined, 2);
    log.appendToolEnd("bash", [], false, 3);
    log.appendToolStart("read", { file_path: "b" }, 4);
    assert.deepEqual(
      log.facts().map((f) => `${f.type}@${f.at}`),
      [
        "user_message@0",
        "tool_start@1",
        "message_end@2",
        "tool_end@3",
        "tool_start@4",
      ],
    );
    assert.equal(log.size, 5);
  });

  it("starts empty", () => {
    const log = createRunLog();
    assert.deepEqual(log.facts(), []);
    assert.equal(log.size, 0);
  });

  it("never drops earlier facts no matter how many are appended", () => {
    const log = createRunLog();
    for (let i = 0; i < 1000; i++) {
      log.appendToolStart("bash", { command: `echo ${i}` }, i);
    }
    assert.equal(log.size, 1000, "the log is unbounded — projections window");
    const first = log.facts()[0];
    assert.ok(first?.type === "tool_start");
    assert.equal(first.args.command, "echo 0");
  });

  it("defaults the timestamp to the current clock when none is given", () => {
    const log = createRunLog();
    const before = Date.now();
    log.appendToolStart("bash", {});
    const fact = log.facts()[0];
    assert.ok(fact !== undefined);
    assert.ok(fact.at >= before && fact.at <= Date.now());
  });
});

describe("run-log — append notification", () => {
  it("notifies each listener once per append with the fact and log", () => {
    const log = new RunLog();
    const seen: RunFact[] = [];
    const alsoSeen: RunFact[] = [];
    const off1 = log.onFact((fact) => seen.push(fact));
    log.onFact((fact, source) => {
      assert.equal(source, log);
      alsoSeen.push(fact);
    });
    const fact = log.appendToolStart("bash", { command: "ls" }, 5);
    assert.deepEqual(seen, [fact]);
    assert.deepEqual(alsoSeen, [fact]);
    off1();
    log.appendMessage([{ type: "text", text: "x" }], undefined, 6);
    assert.equal(seen.length, 1, "unsubscribed listener must go silent");
    assert.equal(alsoSeen.length, 2, "other listeners keep receiving");
  });

  it("the raw append path notifies too", () => {
    const log = createRunLog();
    let count = 0;
    log.onFact(() => {
      count += 1;
    });
    log.append({ type: "tool_start", at: 1, toolName: "bash", args: {} });
    assert.equal(count, 1);
  });

  it("notifies listeners for a user-message append like for any other fact", () => {
    const log = createRunLog();
    const seen: RunFact[] = [];
    log.onFact((fact) => seen.push(fact));
    const fact = log.appendUserMessage("the instruction", 0);
    assert.deepEqual(seen, [fact]);
  });

  it("isolates a throwing listener: the fact stays, the append does not throw", () => {
    const log = createRunLog();
    log.onFact(() => {
      throw new Error("listener boom");
    });
    assert.doesNotThrow(() => log.appendToolStart("bash", {}, 1));
    assert.equal(log.size, 1, "the fact must still be stored");
  });

  it("keeps notifying the other listeners and later appends after a throw", () => {
    const log = createRunLog();
    const seen: string[] = [];
    log.onFact(() => {
      throw new Error("listener boom");
    });
    log.onFact((fact) => seen.push(fact.type));
    log.appendToolStart("bash", {}, 1);
    log.appendMessage([{ type: "text", text: "x" }], undefined, 2);
    assert.deepEqual(seen, ["tool_start", "message_end"]);
  });

  it("reports a throwing listener once instead of on every append", () => {
    initLogger("pi");
    const runLog = createRunLog();
    runLog.onFact(() => {
      throw new Error("listener boom");
    });
    runLog.appendToolStart("bash", {}, 1);
    runLog.appendToolStart("bash", {}, 2);
    runLog.appendToolStart("bash", {}, 3);
    const warns = _getBufferForTesting().filter(
      (entry) => entry.hook === "run-log" && entry.level === "warn",
    );
    assert.equal(warns.length, 1, "one report per log, not one per append");
    assert.equal(warns[0]?.event, "listener_threw");
  });
});

const textPart = (text: string): TextPart => ({ type: "text", text });
const thinkingPart = (thinking: string): ThinkingPart => ({
  type: "thinking",
  thinking,
});

describe("run-log — the forming head (transient partials)", () => {
  const collect = (log: RunLog): LogEvent[] => {
    const events: LogEvent[] = [];
    log.subscribe((event) => events.push(event));
    return events;
  };

  const partialsOf = (events: readonly LogEvent[]) =>
    events.flatMap((event) => (event.kind === "partial" ? [event.parts] : []));

  it("holds the streamed content outside the fact record", () => {
    const log = createRunLog();
    log.setPartial([textPart("hel")]);
    assert.deepEqual(log.partial(), [textPart("hel")]);
    log.setPartial([textPart("hello")]);
    assert.deepEqual(
      log.partial(),
      [textPart("hello")],
      "last write wins (accumulated parts)",
    );
    assert.deepEqual(log.facts(), []);
    assert.equal(log.size, 0, "a partial must never grow the fact log");
  });

  it("carries thinking parts as content, in stream order", () => {
    const log = createRunLog();
    log.setPartial([thinkingPart("Let me think")]);
    assert.deepEqual(log.partial(), [thinkingPart("Let me think")]);
    log.setPartial([thinkingPart("Let me think"), textPart("So")]);
    assert.deepEqual(log.partial(), [
      thinkingPart("Let me think"),
      textPart("So"),
    ]);
    log.setPartial([
      thinkingPart("first"),
      textPart("then text"),
      thinkingPart("then thinking again"),
    ]);
    assert.deepEqual(
      log.partial().map((part) => part.type),
      ["thinking", "text", "thinking"],
      "interleaving order is preserved",
    );
  });

  it("notifies the stream on every change and on the retirement", () => {
    const log = createRunLog();
    const seen: Array<readonly MessagePart[]> = [];
    const off = log.subscribe((event) => {
      assert.equal(event.kind, "partial");
      if (event.kind !== "partial") return;
      seen.push(event.parts);
    });
    log.setPartial([textPart("a")]);
    log.setPartial([textPart("ab")]);
    log.setPartial([]);
    assert.deepEqual(seen, [[textPart("a")], [textPart("ab")], []]);
    off();
    log.setPartial([textPart("c")]);
    assert.equal(seen.length, 3, "an unsubscribed listener goes silent");
  });

  it("stays silent for a repeat of the same partial", () => {
    const log = createRunLog();
    const events = collect(log);
    log.setPartial([textPart("same")]);
    log.setPartial([textPart("same")]);
    assert.equal(partialsOf(events).length, 1);
    log.setPartial([textPart("same"), thinkingPart("same")]);
    log.setPartial([thinkingPart("same"), textPart("same")]);
    assert.equal(
      partialsOf(events).length,
      3,
      "part order is part of the value",
    );
    log.setPartial([]);
    log.setPartial([]);
    assert.equal(
      partialsOf(events).length,
      4,
      "only the retirement that removed a partial fires",
    );
  });

  it("treats a partial with nothing streamable as none", () => {
    const log = createRunLog();
    log.setPartial([textPart("   ")]);
    assert.deepEqual(log.partial(), []);
    log.setPartial([textPart("text")]);
    log.setPartial([]);
    assert.deepEqual(log.partial(), [], "an empty list is a cleared partial");
    log.setPartial([textPart("lead"), thinkingPart("  \n ")]);
    assert.deepEqual(
      log.partial(),
      [textPart("lead")],
      "a blank thinking delta does not erase the text beside it",
    );
  });

  it("never delivers a partial to the fact-only listener", () => {
    const log = createRunLog();
    let appends = 0;
    log.onFact(() => {
      appends += 1;
    });
    log.setPartial([thinkingPart("streaming")]);
    log.setPartial([]);
    assert.equal(appends, 0, "partials must not look like appends");
  });

  it("retires the partial BEFORE the fact, in one dispatch", () => {
    const log = createRunLog();
    const events = collect(log);
    const streamed = [thinkingPart("half a message")];
    log.setPartial(streamed);
    log.appendMessage([thinkingPart("half a message")]);
    assert.deepEqual(
      events.map((event) => event.kind),
      ["partial", "partial", "fact"],
      "the retirement precedes the fact it makes room for",
    );
    assert.deepEqual(
      events.map((event) =>
        event.kind === "partial" ? event.parts.length : event.fact.type,
      ),
      [1, 0, "message_end"],
    );
    assert.deepEqual(log.partial(), []);
    assert.equal(log.size, 1);
  });

  it("emits no partial event for an append with nothing streaming", () => {
    const log = createRunLog();
    const events = collect(log);
    log.appendToolStart("bash", { command: "ls" }, 1);
    log.appendMessage([{ type: "text", text: "x" }], undefined, 2);
    log.appendToolEnd("bash", [], false, 3);
    assert.deepEqual(
      events.map((event) => event.kind),
      ["fact", "fact", "fact"],
    );
  });

  it("keeps the whole stream totally ordered", () => {
    const log = createRunLog();
    const events = collect(log);
    log.appendUserMessage("the instruction", 1);
    log.setPartial([textPart("he")]);
    log.setPartial([textPart("hello")]);
    log.appendMessage([{ type: "text", text: "hello" }], undefined, 2);
    log.appendToolStart("bash", {}, 3);
    log.setPartial([thinkingPart("thinking")]);
    log.appendToolEnd("bash", [], true, 4);
    assert.deepEqual(
      events.map((event) =>
        event.kind === "fact"
          ? `fact:${event.fact.type}`
          : `partial:${event.parts.length}`,
      ),
      [
        "fact:user_message",
        "partial:1",
        "partial:1",
        "partial:0",
        "fact:message_end",
        "fact:tool_start",
        "partial:1",
        "partial:0",
        "fact:tool_end",
      ],
    );
    assert.deepEqual(
      log.facts().map((fact) => fact.type),
      ["user_message", "message_end", "tool_start", "tool_end"],
      "facts() stays the persisted record: no partial joins it",
    );
  });

  it("obsoletes the partial for every fact kind, not just messages", () => {
    const log = createRunLog();
    log.setPartial([textPart("streaming into a tool call")]);
    log.appendToolStart("bash", { command: "ls" }, 1);
    assert.deepEqual(log.partial(), []);
  });

  it("isolates a throwing stream listener from the driver", () => {
    initLogger("pi");
    const log = createRunLog();
    const seen: string[] = [];
    log.subscribe(() => {
      throw new Error("paint boom");
    });
    log.subscribe((event) =>
      seen.push(event.kind === "fact" ? `fact:${event.fact.type}` : "partial"),
    );
    assert.doesNotThrow(() => log.setPartial([textPart("text")]));
    log.setPartial([textPart("more text")]);
    log.appendMessage([{ type: "text", text: "more text" }], undefined, 1);
    assert.deepEqual(
      seen,
      ["partial", "partial", "partial", "fact:message_end"],
      "the next listener still gets every delivery",
    );
    assert.deepEqual(log.partial(), []);
    assert.equal(log.size, 1, "the fact must survive a throwing projection");
    const warns = _getBufferForTesting().filter(
      (entry) => entry.hook === "run-log" && entry.level === "warn",
    );
    assert.equal(warns.length, 1, "one report per log, not one per delta");
    assert.equal(warns[0]?.event, "listener_threw");
  });

  it("keeps facts() pure while a partial streams", () => {
    const log = createRunLog();
    const shapes: string[] = [];
    log.subscribe((event) => {
      shapes.push(
        `${event.kind}[${log
          .facts()
          .map((fact) => fact.type)
          .join(",")}]`,
      );
    });
    log.setPartial([textPart("streaming")]);
    log.appendToolStart("bash", {}, 1);
    assert.deepEqual(shapes, [
      "partial[]",
      "partial[tool_start]",
      "fact[tool_start]",
    ]);
  });
});

describe("run-log — dispatch is never reentrant", () => {
  const shape = (event: LogEvent): string =>
    event.kind === "fact"
      ? `fact:${event.fact.type}`
      : `partial[${event.parts.length}]`;

  it("delivers a fact appended by a listener after the fact in flight", () => {
    const log = createRunLog();
    const writer: string[] = [];
    const later: string[] = [];
    log.onFact((fact) => {
      writer.push(fact.type);
      if (fact.type === "user_message") log.appendToolStart("bash", {}, 2);
    });
    log.onFact((fact) => later.push(fact.type));
    log.appendUserMessage("go", 1);
    assert.deepEqual(writer, ["user_message", "tool_start"]);
    assert.deepEqual(
      later,
      ["user_message", "tool_start"],
      "a later listener must never see a nested event first",
    );
  });

  it("keeps every listener on one total order across nested writes", () => {
    const log = createRunLog();
    const seen: string[][] = [[], [], []];
    log.subscribe((event, source) => {
      seen[0]?.push(shape(event));
      if (event.kind === "fact" && event.fact.type === "tool_start") {
        source.setPartial([textPart("streaming")]);
        source.appendMessage([{ type: "text", text: "tail" }], undefined, 3);
      }
    });
    log.subscribe((event) => seen[1]?.push(shape(event)));
    log.subscribe((event) => seen[2]?.push(shape(event)));
    log.appendToolStart("bash", {}, 1);
    const expected = [
      "fact:tool_start",
      "partial[1]",
      "partial[0]",
      "fact:message_end",
    ];
    assert.deepEqual(seen[0], expected);
    assert.deepEqual(seen[1], expected);
    assert.deepEqual(seen[2], expected);
    assert.equal(log.size, 2, "the nested writes must both be stored");
    assert.deepEqual(log.partial(), []);
  });

  it("keeps flushing the queue after a listener throws mid-delivery", () => {
    const log = createRunLog();
    const seen: string[] = [];
    log.onFact(() => {
      throw new Error("listener boom");
    });
    log.onFact((fact) => {
      seen.push(fact.type);
      if (fact.type === "tool_start") log.appendMessage([], undefined, 2);
    });
    log.onFact((fact) => seen.push(`later:${fact.type}`));
    assert.doesNotThrow(() => log.appendToolStart("bash", {}, 1));
    assert.deepEqual(seen, [
      "tool_start",
      "later:tool_start",
      "message_end",
      "later:message_end",
    ]);
    assert.doesNotThrow(() => log.appendToolStart("read", {}, 3));
    assert.equal(seen.filter((s) => s === "tool_start").length, 2);
  });

  it("records the store-before-delivery order when a listener reads facts()", () => {
    const log = createRunLog();
    const observed: string[] = [];
    log.onFact((fact, source) => {
      observed.push(
        `${fact.type}|${source
          .facts()
          .map((f) => f.type)
          .join(",")}`,
      );
      if (fact.type === "user_message") source.appendToolStart("bash", {}, 2);
    });
    log.appendUserMessage("go", 1);
    assert.deepEqual(observed, [
      "user_message|user_message",
      "tool_start|user_message,tool_start",
    ]);
  });
});

describe("run-log — contextTokens", () => {
  it("sums the prompt sides: input plus cached prompt tokens", () => {
    assert.equal(contextTokens({ input: 10, cacheRead: 5 }), 15);
    assert.equal(
      contextTokens({
        input: 900,
        cacheRead: 8100,
        output: 50,
        totalTokens: 9050,
      }),
      9000,
    );
  });

  it("degrades to input alone when no cache read is reported", () => {
    assert.equal(contextTokens({ input: 120, output: 30 }), 120);
  });

  it("returns undefined when the report is absent or not positive", () => {
    assert.equal(contextTokens(undefined), undefined);
    assert.equal(contextTokens({}), undefined);
    assert.equal(contextTokens({ input: 0, cacheRead: 0 }), undefined);
    assert.equal(contextTokens({ output: 400, totalTokens: 400 }), undefined);
    assert.equal(contextTokens({ input: Number.NaN }), undefined);
    assert.equal(contextTokens({ input: -5 }), undefined);
  });
});
