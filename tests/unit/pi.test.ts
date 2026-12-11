import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { piProcessState } from "../../src/adapters/pi/process.js";
import { JSON_ERROR_REMINDER_MARKER } from "../../src/core/prompts.js";
import { zookeeperPi } from "../../src/pi.js";
import { _getBufferForTesting } from "../../src/utils/logger.js";
import {
  joinedText,
  mockApi,
  resetPiTestState,
  SESSION_CTX,
} from "../testkits/pi-wiring.js";
import {
  buildRuntimeStateFromToml,
  withMissingRuntimeFile,
  withRuntimeFile,
} from "../testkits/runtime-file.js";

afterEach(resetPiTestState);

initTheme();

const POLY_STATE = buildRuntimeStateFromToml("poly");
const MONO_STATE = buildRuntimeStateFromToml("mono");

describe("zookeeperPi — thin entry wiring", () => {
  it("registers the resident event handlers against runtime.json (poly full)", async () => {
    await withRuntimeFile(POLY_STATE, async () => {
      const api = mockApi();
      await zookeeperPi(api as any);
      assert.equal(typeof api.handlers.session_start, "function");
      assert.equal(typeof api.handlers.session_shutdown, "function");
      assert.equal(typeof api.handlers.before_agent_start, "function");
      assert.equal(typeof api.handlers.resources_discover, "function");
      assert.equal(typeof api.handlers.tool_result, "function");
      assert.equal(typeof api.handlers.context, "function");
      assert.equal(typeof api.handlers.message_end, "function");
      assert.equal(typeof api.handlers.agent_end, "function");
      assert.equal(typeof api.handlers.ui_prompt_start, "function");
      assert.equal(typeof api.handlers.ui_prompt_end, "function");

      assert.deepEqual(
        api.shortcuts.filter((s) => s.shortcut === "ctrl+tab"),
        [],
        "no ctrl+tab shortcut may be registered",
      );

      assert.ok(
        api.renderers.some(
          (r) =>
            r.customType === "zoo-notice" && typeof r.renderer === "function",
        ),
        "zoo-notice renderer must be registered",
      );

      const prompt = (await api.handlers.before_agent_start(
        { messageType: "user", systemPrompt: "base" },
        SESSION_CTX,
      )) as { systemPrompt: string } | undefined;
      assert.ok(prompt, "the handler must admit the event's session");
      assert.ok(prompt.systemPrompt.startsWith("<Role>"));

      const resources = (await api.handlers.resources_discover(
        undefined,
        SESSION_CTX,
      )) as { skillPaths: string[] } | undefined;
      assert.ok(resources, "the handler must admit the event's session");
      assert.equal(resources.skillPaths.length, 10);
      for (const path of resources.skillPaths) {
        assert.ok(
          !/beaver-|kiwi-|mola-/.test(path),
          `${path} must not be a dolphin-denied skill`,
        );
      }

      const toolResult = (await api.handlers.tool_result(
        {
          type: "tool_result",
          toolName: "browser",
          toolCallId: "call-json",
          content: [
            { type: "text", text: "Error: json parse error at line 3" },
          ],
          isError: true,
        },
        SESSION_CTX,
      )) as { content: { type: string; text?: string }[] } | undefined;
      assert.ok(
        toolResult,
        "json-error-nudge must fire on the real poly profile",
      );
      assert.ok(
        joinedText(toolResult).includes(JSON_ERROR_REMINDER_MARKER),
        "output must carry the JSON reminder marker",
      );

      const messageEnd = (await api.handlers.message_end(
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "[m3] hello" }],
          },
        },
        SESSION_CTX,
      )) as
        | {
            message: {
              role: string;
              content: { type: string; text: string }[];
            };
          }
        | undefined;
      assert.ok(messageEnd);
      assert.equal(messageEnd?.message?.content[0]?.text, "hello");
    });
  });
  it("fails closed when runtime.json is missing or invalid", async () => {
    await withMissingRuntimeFile(async () => {
      const api = mockApi();
      await zookeeperPi(api as any);
      assert.equal(api.tools.length, 0);
      assert.equal(api.commands.length, 0);
      assert.equal(typeof api.handlers.session_start, "function");
    });
  });

  it("initializes pi logger before loadConfig when runtime.json is missing or invalid", async () => {
    const stderrChunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      await withMissingRuntimeFile(async () => {
        await zookeeperPi(mockApi() as any);
      });
      await withRuntimeFile("{not-json", async () => {
        await zookeeperPi(mockApi() as any);
      });
    } finally {
      process.stderr.write = origWrite;
    }

    assert.equal(
      stderrChunks.some((line) =>
        line.includes("logger used before initLogger"),
      ),
      false,
      `unexpected stderr warning: ${stderrChunks.join("")}`,
    );
    const invalidEvents = _getBufferForTesting().filter(
      (entry) => entry.event === "runtime_file_invalid",
    );
    assert.equal(invalidEvents.length, 2);
    for (const entry of invalidEvents) {
      assert.equal(entry.host, "pi");
    }
  });
});

describe("zookeeperPi — configuration generations", () => {
  it("keeps the session identities and the run records across a reload", async () => {
    await withRuntimeFile(MONO_STATE, async () => {
      await zookeeperPi(mockApi() as any);
    });
    const process = piProcessState();
    process.sessionAgents.bind("sess-keep", "mola");
    process.runs.start({
      id: "call-keep",
      agent: "lynx",
      parentSession: "sess-keep",
      startedAt: 100,
    });

    await withRuntimeFile(POLY_STATE, async () => {
      const api = mockApi();
      await zookeeperPi(api as any);

      assert.equal(
        piProcessState(),
        process,
        "the reload keeps the process owner",
      );
      assert.equal(
        process.sessionAgents.resolve("sess-keep"),
        "mola",
        "the binding survives the reload",
      );
      assert.equal(
        process.runs.get("call-keep")?.agent,
        "lynx",
        "the run record survives the reload",
      );

      const prompt = (await api.handlers.before_agent_start(
        { messageType: "user", systemPrompt: "base" },
        { sessionManager: { getSessionId: () => "sess-keep" } },
      )) as { systemPrompt: string } | undefined;
      assert.ok(prompt, "the handler must admit the bound session");
      assert.ok(
        prompt.systemPrompt.includes("你是 mola"),
        `the bound agent's prompt must survive the reload: ${prompt.systemPrompt}`,
      );
    });
  });

  it("parses a new generation on reload", async () => {
    await withRuntimeFile(MONO_STATE, async () => {
      const api = mockApi();
      await zookeeperPi(api as any);
      assert.equal(
        api.tools.some((t: any) => t.name === "subagent"),
        false,
        "mono omits the subagent tool",
      );
      assert.equal(
        api.handlers.tool_call,
        undefined,
        "mono omits the delegation gate",
      );
      assert.equal(
        api.commands.some((c: any) => c.name === "mola"),
        true,
        "mono keeps its own agents",
      );
    });

    await withRuntimeFile(POLY_STATE, async () => {
      const api = mockApi();
      await zookeeperPi(api as any);
      assert.equal(
        api.tools.some((t: any) => t.name === "subagent"),
        true,
        "the reload picks up poly's subagent tool",
      );
      assert.equal(
        typeof api.handlers.tool_call,
        "function",
        "the reload picks up poly's delegation gate",
      );
    });
  });
});
