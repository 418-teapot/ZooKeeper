import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  createOpenCodeMessageInjector,
  type OpenCodeInjectorSession,
} from "../../../../src/adapters/opencode/message-injector.js";
import { _resetForTesting, initLogger } from "../../../../src/utils/logger.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

let _loggerDir: string;

beforeEach(() => {
  _resetForTesting();
  _loggerDir = makeTmpDir("zoo-msg-injector-oc");
  initLogger("opencode", { logDir: _loggerDir });
});

afterEach(() => {
  _resetForTesting();
  try {
    rmSync(_loggerDir, { recursive: true, force: true });
  } catch {}
});

interface PromptCall {
  sessionID: string;
  text: string;
  delivery?: "steer" | "queue";
  metadata?: Record<string, unknown>;
}

function makeSession(options: { promptRejects?: Error } = {}): {
  session: OpenCodeInjectorSession;
  calls: PromptCall[];
} {
  const calls: PromptCall[] = [];
  const session: OpenCodeInjectorSession = {
    prompt: async (input) => {
      calls.push(input);
      if (options.promptRejects) throw options.promptRejects;
    },
  };
  return { session, calls };
}

describe("OpenCode V2 message injector", () => {
  it("injects text via V2 session.prompt with queue delivery and zooInjected metadata", async () => {
    const { session, calls } = makeSession();
    const injector = createOpenCodeMessageInjector(session);

    await injector.inject("sess-1", "启动调查");

    assert.deepEqual(calls, [
      {
        sessionID: "sess-1",
        text: "启动调查",
        delivery: "queue",
        metadata: { zooInjected: true },
      },
    ]);
  });

  it("rejects when session or session.prompt is unavailable", async () => {
    const noMethod = createOpenCodeMessageInjector({});
    await assert.rejects(
      () => noMethod.inject("sess-1", "x"),
      /session\.prompt/,
    );

    const nullSession = createOpenCodeMessageInjector(null);
    await assert.rejects(
      () => nullSession.inject("sess-1", "x"),
      /session\.prompt/,
    );
  });

  it("propagates a session.prompt rejection", async () => {
    const { session } = makeSession({ promptRejects: new Error("boom") });
    const injector = createOpenCodeMessageInjector(session);

    await assert.rejects(() => injector.inject("sess-1", "x"), /boom/);
  });
});
