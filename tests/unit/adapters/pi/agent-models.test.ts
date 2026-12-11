import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolvePiAgentModels } from "../../../../src/adapters/pi/agent-models.js";

describe("resolvePiAgentModels", () => {
  it('resolves custom provider models into an agent → "provider/id" map', () => {
    const map = resolvePiAgentModels({
      agents: {
        lynx: {
          model: {
            provider: "Dummy",
            key: "dummy-small",
            id: "dummy-small",
            kind: "custom",
          },
        },
        beaver: {
          model: {
            provider: "Cambricon",
            key: "glm-5.3",
            id: "cambricon/glm-5.3",
            kind: "custom",
          },
        },
      },
    });
    assert.deepEqual(map, {
      lynx: "Dummy/dummy-small",
      beaver: "Cambricon/cambricon/glm-5.3",
    });
  });

  it("maps provider via hostAliases.pi when present and non-empty", () => {
    const map = resolvePiAgentModels({
      agents: {
        dolphin: {
          model: {
            provider: "OpenAI",
            key: "gpt-6-astra",
            id: "gpt-6-astra",
            kind: "builtin",
          },
        },
        lynx: {
          model: {
            provider: "Dummy",
            key: "dummy-small",
            id: "dummy-small",
            kind: "custom",
          },
        },
      },
      hostAliases: {
        opencode: { OpenAI: "openai" },
        pi: { OpenAI: "openai-codex", Dummy: "dummy-pi" },
      },
    });
    assert.deepEqual(map, {
      dolphin: "openai-codex/gpt-6-astra",
      lynx: "dummy-pi/dummy-small",
    });
  });

  it("skips builtin models without a valid hostAliases.pi entry (fail-closed)", () => {
    const map = resolvePiAgentModels({
      agents: {
        dolphin: {
          model: {
            provider: "OpenAI",
            key: "gpt-6-astra",
            id: "gpt-6-astra",
            kind: "builtin",
          },
        },
        mola: {
          model: {
            provider: "EmptyAlias",
            key: "gpt-6",
            id: "gpt-6",
            kind: "builtin",
          },
        },
        beaver: {
          model: {
            provider: "Cambricon",
            key: "glm-5.3",
            id: "glm-5.3",
            kind: "custom",
          },
        },
      },
      hostAliases: {
        pi: { EmptyAlias: "" },
      },
    });
    assert.deepEqual(map, {
      beaver: "Cambricon/glm-5.3",
    });
  });

  it("skips agents with null, missing, or malformed model descriptors", () => {
    const map = resolvePiAgentModels({
      agents: {
        lynx: {
          model: {
            provider: "Dummy",
            id: "dummy-small",
            kind: "custom",
          },
        },
        beaver: { model: null },
        spider: {},
        eagle: { model: "Dummy/dummy" },
        kiwi: { model: { provider: "", id: "x", kind: "custom" } },
        mola: { model: { provider: "Dummy", id: "", kind: "custom" } },
        dolphin: { model: { provider: "Dummy", id: "x", kind: "" } },
        ghost: "not-an-object",
      },
      hostAliases: "invalid",
    });
    assert.deepEqual(map, { lynx: "Dummy/dummy-small" });
  });

  it("returns an empty map for null, non-object, or absent agents", () => {
    assert.deepEqual(resolvePiAgentModels(null), {});
    assert.deepEqual(resolvePiAgentModels(undefined), {});
    assert.deepEqual(resolvePiAgentModels("agents"), {});
    assert.deepEqual(resolvePiAgentModels([1, 2]), {});
    assert.deepEqual(resolvePiAgentModels({}), {});
    assert.deepEqual(resolvePiAgentModels({ agents: null }), {});
    assert.deepEqual(resolvePiAgentModels({ agents: [] }), {});
    assert.deepEqual(resolvePiAgentModels({ agents: {} }), {});
  });
});
