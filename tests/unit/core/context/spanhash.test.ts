import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canon } from "../../../../src/core/context/canon.js";
import type { HostMessage } from "../../../../src/core/context/lens.js";
import {
  PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
  PRUNED_TOOL_OUTPUT_REPLACEMENT,
} from "../../../../src/core/context/message-parts.js";
import {
  checkSpan,
  computeSpanHash,
  fnv1a,
  type HashedSpan,
  validateBlock,
} from "../../../../src/core/context/spanhash.js";
import {
  makeAssistantMsg,
  makeMsg,
  projectMessages,
  setRegionText,
} from "../../../testkits/context.js";

function makeTranscript(): HostMessage[] {
  return [
    makeMsg("user", ["prompt"]),
    makeMsg("assistant", ["reply"]),
    makeMsg("user", ["question"]),
    makeMsg("assistant", ["answer"]),
    makeMsg("user", ["next"]),
    makeMsg("assistant", ["done"]),
  ];
}

function makeBlock(
  history: HostMessage[],
  start: number,
  end: number,
): HashedSpan {
  return {
    start,
    end,
    spanHash: computeSpanHash(projectMessages(history), start, end),
  };
}

describe("truncation", () => {
  it("a block is invalidated when the tail is cut into its interval", () => {
    const history = makeTranscript();
    const block = makeBlock(history, 1, 5);
    assert.equal(
      validateBlock(projectMessages(history.slice(0, 4)), block),
      false,
    );
  });

  it("a block survives truncation that keeps its interval intact", () => {
    const history = makeTranscript();
    const block = makeBlock(history, 1, 5);
    assert.equal(
      validateBlock(projectMessages(history.slice(0, 5)), block),
      true,
    );
    assert.equal(
      validateBlock(projectMessages(history.slice(0, 6)), block),
      true,
    );
  });
});

describe("compaction replacement", () => {
  it("a covered message replaced by a summary message invalidates the block", () => {
    const history = makeTranscript();
    const block = makeBlock(history, 1, 5);
    const compacted = [...history];
    compacted[2] = makeMsg("user", ["[summary of messages 1-4]"]);
    assert.equal(validateBlock(projectMessages(compacted), block), false);
  });

  it("an identical-content replacement keeps the block valid (control)", () => {
    const history = makeTranscript();
    const block = makeBlock(history, 1, 5);
    const same = [...history];
    same[2] = makeMsg("user", [history[2].regions[0].get()]);
    assert.equal(validateBlock(projectMessages(same), block), true);
  });
});

describe("mid-span rewrite", () => {
  it("a same-length middle rewrite is caught although endpoints are untouched", () => {
    const history = makeTranscript();
    const block = makeBlock(history, 1, 5);
    const rewritten = [...history];
    rewritten[3] = makeMsg("assistant", ["answrX"]);
    assert.equal(validateBlock(projectMessages(rewritten), block), false);
  });
});

describe("fork prefix", () => {
  it("a block fully inside the preserved prefix survives the fork", () => {
    const history = makeTranscript();
    const block = makeBlock(history, 1, 5);
    const forked = history.slice(0, 5);
    assert.equal(validateBlock(projectMessages(forked), block), true);
  });

  it("a fork that cuts into the interval makes the block out of bounds", () => {
    const history = makeTranscript();
    const block = makeBlock(history, 1, 5);
    const forked = history.slice(0, 3);
    assert.equal(validateBlock(projectMessages(forked), block), false);
  });

  it("a diverged tail beyond the interval leaves the block alive", () => {
    const history = makeTranscript();
    const block = makeBlock(history, 1, 5);
    const diverged = [...history];
    diverged[5] = makeMsg("assistant", ["divergent tail"]);
    assert.equal(validateBlock(projectMessages(diverged), block), true);
  });
});

describe("suicide block protection", () => {
  it("prune placeholder replacement keeps validation passing", () => {
    const history: HostMessage[] = [
      makeMsg("user", ["prompt"]),
      makeAssistantMsg({
        text: "let me check",
        thinking: "reasoning",
        toolCalls: [
          { name: "bash", input: "ls -la", output: "files" },
          { name: "edit", input: "big payload", output: "ok" },
        ],
      }),
      makeMsg("user", ["question"]),
      makeMsg("assistant", ["answer"]),
    ];
    const block = makeBlock(history, 1, 3);
    const mutated = history[1];
    const canonBefore = canon(projectMessages([mutated]), 0);

    setRegionText(mutated, 3, PRUNED_TOOL_OUTPUT_REPLACEMENT);
    setRegionText(mutated, 4, PRUNED_TOOL_ERROR_INPUT_REPLACEMENT);
    setRegionText(mutated, 2, PRUNED_TOOL_ERROR_INPUT_REPLACEMENT);

    assert.equal(canon(projectMessages([mutated]), 0), canonBefore);
    assert.equal(validateBlock(projectMessages(history), block), true);
  });

  it("a line-start ref marker in content breaks validation (hashed verbatim)", () => {
    const history: HostMessage[] = [
      makeMsg("user", ["prompt"]),
      makeAssistantMsg({
        text: "let me check",
        thinking: "reasoning",
        toolCalls: [
          { name: "bash", input: "ls -la", output: "files" },
          { name: "edit", input: "big payload", output: "ok" },
        ],
      }),
      makeMsg("user", ["question"]),
      makeMsg("assistant", ["answer"]),
    ];
    const block = makeBlock(history, 1, 3);
    setRegionText(history[1], 0, "[m2] let me check");

    assert.equal(validateBlock(projectMessages(history), block), false);
  });
});

describe("hidden messages", () => {
  it("hidden messages occupy ordinals and participate in the hash", () => {
    const original = [
      makeMsg("user", ["p"]),
      makeMsg("assistant", ["h"], { hidden: true }),
      makeMsg("user", ["q"]),
    ];
    const rewritten = [
      makeMsg("user", ["p"]),
      makeMsg("assistant", ["DIFFERENT"], { hidden: true }),
      makeMsg("user", ["q"]),
    ];
    assert.notEqual(
      computeSpanHash(projectMessages(original), 0, 3),
      computeSpanHash(projectMessages(rewritten), 0, 3),
    );
  });

  it("a hidden flag flip does not change the span hash", () => {
    const visible = [
      makeMsg("user", ["p"]),
      makeMsg("assistant", ["h"], { hidden: false }),
      makeMsg("user", ["q"]),
    ];
    const hidden = [
      makeMsg("user", ["p"]),
      makeMsg("assistant", ["h"], { hidden: true }),
      makeMsg("user", ["q"]),
    ];
    assert.equal(
      computeSpanHash(projectMessages(visible), 0, 3),
      computeSpanHash(projectMessages(hidden), 0, 3),
    );
  });
});

describe("rolling composition", () => {
  it("is deterministic for identical input", () => {
    const history = makeTranscript();
    assert.equal(
      computeSpanHash(projectMessages(history), 1, 5),
      computeSpanHash(projectMessages(history), 1, 5),
    );
  });

  it("is order-sensitive", () => {
    const ab = [makeMsg("user", ["a"]), makeMsg("user", ["b"])];
    const ba = [makeMsg("user", ["b"]), makeMsg("user", ["a"])];
    assert.notEqual(
      computeSpanHash(projectMessages(ab), 0, 2),
      computeSpanHash(projectMessages(ba), 0, 2),
    );
  });

  it("does not confuse a two-message span [a, b] with a single [ab]", () => {
    const two = [makeMsg("user", ["a"]), makeMsg("user", ["b"])];
    const one = [makeMsg("user", ["ab"])];
    assert.notEqual(
      computeSpanHash(projectMessages(two), 0, 2),
      computeSpanHash(projectMessages(one), 0, 1),
    );
  });

  it("returns a fixed-length lowercase hex string", () => {
    const history = makeTranscript();
    for (const span of [
      [0, 6],
      [1, 5],
      [2, 3],
    ]) {
      const [start, end] = span;
      assert.match(
        computeSpanHash(projectMessages(history), start, end),
        /^[0-9a-f]{8}$/,
      );
    }
  });
});

describe("fnv1a", () => {
  it("matches the standard FNV-1a 32-bit test vectors", () => {
    assert.equal(fnv1a(""), 0x811c9dc5);
    assert.equal(fnv1a("a"), 0xe40c292c);
    assert.equal(fnv1a("foobar"), 0xbf9cf968);
  });
});

describe("range defense", () => {
  it("throws on a negative start", () => {
    assert.throws(
      () => computeSpanHash(projectMessages(makeTranscript()), -1, 3),
      RangeError,
    );
  });

  it("throws when the end exceeds the history length", () => {
    assert.throws(
      () => computeSpanHash(projectMessages(makeTranscript()), 1, 9),
      RangeError,
    );
  });

  it("throws on an empty or inverted span", () => {
    const history = makeTranscript();
    assert.throws(
      () => computeSpanHash(projectMessages(history), 2, 2),
      RangeError,
    );
    assert.throws(
      () => computeSpanHash(projectMessages(history), 4, 2),
      RangeError,
    );
  });

  it("validateBlock reports invalid spans as false without throwing", () => {
    const history = makeTranscript();
    const invalid: HashedSpan[] = [
      { start: -1, end: 3, spanHash: "00000000" },
      { start: 1, end: 9, spanHash: "00000000" },
      { start: 3, end: 3, spanHash: "00000000" },
      { start: 4, end: 2, spanHash: "00000000" },
    ];
    for (const block of invalid) {
      assert.equal(validateBlock(projectMessages(history), block), false);
    }
  });
});

describe("checkSpan", () => {
  it("reports a match with both hashes equal and the transcript length", () => {
    const history = makeTranscript();
    const block = makeBlock(history, 1, 5);

    const check = checkSpan(projectMessages(history), block);

    assert.equal(check.valid, true);
    assert.equal(check.reason, "match");
    assert.equal(check.storedHash, block.spanHash);
    assert.equal(check.currentHash, block.spanHash);
    assert.equal(check.historyLength, 6);
  });

  it("exposes the recomputed hash on a mid-span rewrite", () => {
    const history = makeTranscript();
    const block = makeBlock(history, 1, 5);
    setRegionText(history[2], 0, "rewritten inside the span");

    const check = checkSpan(projectMessages(history), block);

    assert.equal(check.valid, false);
    assert.equal(check.reason, "hash-mismatch");
    assert.equal(check.storedHash, block.spanHash);
    assert.notEqual(check.currentHash, block.spanHash);
    assert.equal(check.currentHash?.length, 8);
    assert.equal(check.historyLength, 6);
    assert.equal(validateBlock(projectMessages(history), block), false);
  });

  it("reports out-of-bounds with no current hash after a truncation", () => {
    const history = makeTranscript();
    const block = makeBlock(history, 1, 5);
    const truncated = history.slice(0, 3);

    const check = checkSpan(projectMessages(truncated), block);

    assert.equal(check.valid, false);
    assert.equal(check.reason, "out-of-bounds");
    assert.equal(check.currentHash, null);
    assert.equal(check.storedHash, block.spanHash);
    assert.equal(check.historyLength, 3);
  });

  it("reports a negative start as out-of-bounds", () => {
    const history = makeTranscript();
    const check = checkSpan(projectMessages(history), {
      start: -1,
      end: 3,
      spanHash: "00000000",
    });

    assert.equal(check.reason, "out-of-bounds");
    assert.equal(check.currentHash, null);
    assert.equal(check.historyLength, 6);
  });

  it("reports an empty or inverted span separately from a bound break", () => {
    const history = makeTranscript();
    const empty = checkSpan(projectMessages(history), {
      start: 2,
      end: 2,
      spanHash: "00000000",
    });
    const inverted = checkSpan(projectMessages(history), {
      start: 4,
      end: 2,
      spanHash: "00000000",
    });

    assert.equal(empty.reason, "empty-span");
    assert.equal(inverted.reason, "empty-span");
    assert.equal(empty.valid, false);
    assert.equal(empty.currentHash, null);
  });

  it("keeps the stored hash verbatim in every outcome", () => {
    const history = makeTranscript();
    const block: HashedSpan = { start: 0, end: 6, spanHash: "ffffffff" };

    const check = checkSpan(projectMessages(history), block);

    assert.equal(check.reason, "hash-mismatch");
    assert.equal(check.storedHash, "ffffffff");
  });
});
