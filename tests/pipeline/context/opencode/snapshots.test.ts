import { afterAll, beforeEach, describe, test } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertScenarioMatchesSnapshot } from "../runner-core.js";
import { createPipelineSandbox } from "../sandbox.js";
import { resetPipelineState } from "../teardown.js";
import { createOpenCodePipelineHost } from "./host.js";
import { ALL_SCENARIOS } from "./scenarios/index.js";

const SNAPSHOT_DIR = join(dirname(fileURLToPath(import.meta.url)), "snapshots");

const UPDATE = process.env.ZOO_SNAPSHOT_UPDATE === "1";

const SANDBOX = createPipelineSandbox("opencode-snapshots");

const HOST = createOpenCodePipelineHost(SANDBOX);

beforeEach(() => {
  resetPipelineState(SANDBOX);
});

afterAll(() => {
  SANDBOX.dispose();
});

describe("snapshot baseline (opencode)", () => {
  for (const scenario of ALL_SCENARIOS) {
    test(scenario.id, async () => {
      await assertScenarioMatchesSnapshot(scenario, HOST, SNAPSHOT_DIR, UPDATE);
    });
  }
});
