import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { resolvePiAgentModels } from "../../src/adapters/pi/agent-models.js";
import {
  createPiScope,
  loadConfig,
  type PiProcessScope,
} from "../../src/adapters/pi/config.js";
import { piProcessState } from "../../src/adapters/pi/process.js";
import { buildPiSubagentExtension } from "../../src/adapters/pi/publisher.js";
import { buildPlugin } from "../../src/opencode.js";
import { zookeeperPi } from "../../src/pi.js";
import { _resetForTesting } from "../../src/utils/logger.js";
import { POLY_RAW, POLY_RUNTIME } from "../testkits/config.js";
import { createFakeOpenCodeContext } from "../testkits/opencode-v2.js";
import { mockApi, resetPiTestState } from "../testkits/pi-wiring.js";
import {
  buildRuntimeStateFromToml,
  withRuntimeFile,
} from "../testkits/runtime-file.js";

afterEach(() => {
  resetPiTestState();
  _resetForTesting();
});

initTheme();

const POLY_STATE = buildRuntimeStateFromToml("poly");

function realPiScope(): PiProcessScope {
  const rawConfig = loadConfig();
  const runtimeConfig = rawConfig.runtime ?? {};
  return createPiScope({
    runtimeConfig,
    rawConfig,
    subagentModels: resolvePiAgentModels(rawConfig),
  });
}

function toolNames(api: ReturnType<typeof mockApi>): string[] {
  return (api.tools as { name: string }[]).map((tool) => tool.name).sort();
}

function failingApi(message: string): ReturnType<typeof mockApi> {
  const api = mockApi();
  return {
    ...api,
    registerCommand(): void {
      throw new Error(message);
    },
  };
}

describe("start protocol — every real entry", () => {
  it("delivers the same pi surface to the main and the subagent entry", async () => {
    const mainApi = mockApi();
    const childApi = mockApi();
    await withRuntimeFile(POLY_STATE, async () => {
      await zookeeperPi(mainApi as any);
      await buildPiSubagentExtension(realPiScope(), {
        agent: "beaver",
        process: piProcessState(),
      })(childApi as any);
    });

    assert.deepEqual(
      Object.keys(childApi.handlers).sort(),
      Object.keys(mainApi.handlers).sort(),
      "both entries bind the same event keys",
    );
    assert.deepEqual(toolNames(childApi), toolNames(mainApi));
    assert.deepEqual(
      childApi.commands.map((command) => command.name).sort(),
      mainApi.commands.map((command) => command.name).sort(),
    );
  });

  it("rethrows the pi main entry's own start error and runs no later write", async () => {
    const api = failingApi("main write failed");

    await withRuntimeFile(POLY_STATE, async () => {
      await assert.rejects(zookeeperPi(api as any), /main write failed/);
    });

    assert.equal(api.renderers.length, 0, "the renderer write never runs");
    assert.deepEqual(Object.keys(api.handlers), [], "no event key is bound");
  });

  it("rethrows the pi subagent entry's own start error and reports no close", async () => {
    const api = failingApi("child write failed");
    const closes: unknown[] = [];

    await withRuntimeFile(POLY_STATE, async () => {
      await assert.rejects(
        buildPiSubagentExtension(realPiScope(), {
          agent: "beaver",
          process: piProcessState(),
          onClose: (close) => closes.push(close),
        })(api as any),
        /child write failed/,
      );
    });

    assert.equal(api.renderers.length, 0, "the renderer write never runs");
    assert.deepEqual(closes, [], "the failed start closed its own runtime");
  });

  it("rethrows the OpenCode entry's own start error before any host write", async () => {
    const fake = createFakeOpenCodeContext({
      agents: { dolphin: { mode: "primary" } },
    });

    await assert.rejects(
      buildPlugin(
        {
          ...fake.ctx,
          rpc: {
            register: async () => {
              throw new Error("rpc failed");
            },
          },
        },
        POLY_RUNTIME,
        POLY_RAW,
      ),
      /rpc failed/,
    );
    assert.equal(fake.isEventSubscribed(), false);
  });
});
