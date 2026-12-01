import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PiAgentMessage } from "../../../../src/adapters/pi/types.js";
import { assertScenarioMatchesSnapshot } from "../runner-core.js";
import { createPipelineSandbox } from "../sandbox.js";
import { resetPipelineState } from "../teardown.js";
import { createPiPipelineHost } from "./host.js";
import {
  assistantMsg,
  textPart,
  toolCallPart,
  toolResultMsg,
  userMsg,
} from "./messages.js";
import { ALL_SCENARIOS } from "./scenarios/index.js";

const SNAPSHOT_DIR = join(dirname(fileURLToPath(import.meta.url)), "snapshots");

const UPDATE = process.env.ZOO_SNAPSHOT_UPDATE === "1";

const SANDBOX = createPipelineSandbox("pi-snapshots");

beforeEach(() => {
  resetPipelineState(SANDBOX);
});

afterAll(() => {
  SANDBOX.dispose();
});

describe("snapshot baseline (pi)", () => {
  for (const scenario of ALL_SCENARIOS) {
    test(scenario.id, async () => {
      await assertScenarioMatchesSnapshot(
        scenario,
        createPiPipelineHost(SANDBOX),
        SNAPSHOT_DIR,
        UPDATE,
      );
    });
  }
});

describe("pi lane smoke — production-entry transform", () => {
  test("runs a trivial round through runTransform with refs injected and input purity", async () => {
    const SID = "pi-smoke-transform";
    const host = createPiPipelineHost(SANDBOX);
    const msgs: PiAgentMessage[] = [
      userMsg("hello"),
      assistantMsg([toolCallPart("c1", "bash", { cmd: "ls" })], {
        usage: { input: 500, output: 100 },
      }),
      toolResultMsg("c1", "bash", [textPart("total 12")]),
      assistantMsg([textPart("done")], {
        usage: { input: 600, output: 80 },
      }),
    ];
    const snapshot = structuredClone(msgs);
    const originals = [...msgs];

    await host.runTransform(
      SID,
      msgs,
      { activeMessages: 0, dedup: {}, purgeErrors: {} },
      false,
      () => {},
    );

    const capture = host.captureView(msgs);

    expect(capture[0]?.text).toMatch(/^\[m\d+\] /);
    expect(capture[2]?.toolParts[0]?.output).toMatch(/^\[m\d+\] total 12/);

    expect(msgs[0]).not.toBe(originals[0]);
    originals.forEach((original, i) => {
      expect(original).toEqual(snapshot[i]);
    });
  });

  test("no-ops cleanly on an empty message array", async () => {
    const host = createPiPipelineHost(SANDBOX);
    const msgs: PiAgentMessage[] = [];
    await host.runTransform(
      "pi-smoke-empty",
      msgs,
      { activeMessages: 0, dedup: {}, purgeErrors: {} },
      false,
      () => {},
    );
    expect(host.captureView(msgs)).toEqual([]);
  });
});
