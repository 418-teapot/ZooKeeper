import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import { history } from "../../../../src/adapters/opencode/history.js";
import {
  isCompactionMessage,
  isSyntheticMessage,
  type OpenCodeAssistantMessage,
  type OpenCodeMessage,
  type OpenCodeUserMessage,
  readMessageUsage,
} from "../../../../src/adapters/opencode/types.js";

describe("OpenCode V2 types and helpers", () => {
  it("SessionRequestMessage is accepted by history and OpenCodeMessage text/tool shapes align", () => {
    const reqUser: SessionRequestMessage = {
      id: "u1",
      role: "user",
      content: [{ type: "text", text: "hello" }],
      metadata: { zooSynthetic: true },
    };
    const reqAssistant: SessionRequestMessage = {
      id: "a1",
      role: "assistant",
      content: [
        { type: "reasoning", text: "thinking" },
        { type: "tool-call", id: "c1", name: "bash", input: { cmd: "ls" } },
        {
          type: "tool-result",
          id: "c1",
          name: "bash",
          result: { type: "text", value: "ok" },
          providerExecuted: true,
        },
      ],
    };
    const projection = history([reqUser, reqAssistant]);
    assert.equal(projection.messages.length, 2);
    assert.equal(projection.invocations.length, 1);

    const user: OpenCodeUserMessage = {
      id: "u1",
      role: "user",
      content: [{ type: "text", text: "hello" }],
    };
    const assistant: OpenCodeAssistantMessage = {
      id: "a1",
      role: "assistant",
      content: [{ type: "text", text: "world" }],
    };
    assert.equal(user.role, "user");
    assert.equal(assistant.role, "assistant");
  });

  it("isSyntheticMessage checks metadata.zooSynthetic", () => {
    const synthetic: OpenCodeMessage = {
      id: "zoo-fold-b1",
      role: "user",
      content: [{ type: "text", text: "summary" }],
      metadata: { zooSynthetic: true },
    };
    const plain: OpenCodeMessage = {
      id: "u1",
      role: "user",
      content: [{ type: "text", text: "hi" }],
    };
    assert.equal(isSyntheticMessage(synthetic), true);
    assert.equal(isSyntheticMessage(plain), false);
    assert.equal(isSyntheticMessage(null), false);
  });

  it("isCompactionMessage detects metadata flags and compaction parts", () => {
    const byMeta: OpenCodeMessage = {
      id: "c1",
      role: "user",
      content: [{ type: "text", text: "checkpoint" }],
      metadata: { zooCompaction: true },
    };
    const byPart: OpenCodeMessage = {
      id: "a1",
      role: "assistant",
      content: [
        { type: "compaction", provider: "anthropic", text: "compacted" },
      ],
    };
    const byLegacyMeta: OpenCodeMessage = {
      id: "c2",
      role: "user",
      content: [{ type: "text", text: "legacy" }],
      metadata: { compaction: true },
    };
    const plain: OpenCodeMessage = {
      id: "a2",
      role: "assistant",
      content: [{ type: "text", text: "normal" }],
    };
    assert.equal(isCompactionMessage(byMeta), true);
    assert.equal(isCompactionMessage(byPart), true);
    assert.equal(isCompactionMessage(byLegacyMeta), false);
    assert.equal(isCompactionMessage(plain), false);
    assert.equal(isCompactionMessage(undefined), false);
  });

  it("readMessageUsage reads __zooUsage.cache and ignores legacy metadata.tokens", () => {
    const withNested: OpenCodeMessage = {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      metadata: {
        __zooUsage: {
          input: 100,
          output: 25,
          reasoning: 10,
          cache: { read: 40, write: 5 },
        },
      },
    };
    assert.deepEqual(readMessageUsage(withNested), {
      input: 100,
      output: 25,
      reasoning: 10,
      cacheRead: 40,
      cacheWrite: 5,
    });

    const withLegacyTokens: OpenCodeMessage = {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      metadata: {
        tokens: {
          input: 50,
          output: 12,
          cacheRead: 8,
          cacheWrite: 2,
        },
      },
    };
    assert.equal(readMessageUsage(withLegacyTokens), undefined);

    const withoutUsage: OpenCodeMessage = {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
    };
    assert.equal(readMessageUsage(withoutUsage), undefined);
  });
});
