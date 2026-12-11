import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatToastMessage } from "../../../../src/core/ports/tool-host.js";

describe("formatToastMessage", () => {
  it("prefixes the source in the [zoo][source] tag", () => {
    assert.equal(
      formatToastMessage({
        source: "context-pruning",
        level: "warning",
        text: "上下文吃紧：已用 90%",
      }),
      "[zoo][context-pruning] 上下文吃紧：已用 90%",
    );
  });

  it("renders the level independently of the message text", () => {
    assert.equal(
      formatToastMessage({ source: "x", level: "info", text: "hi" }),
      "[zoo][x] hi",
    );
  });
});
