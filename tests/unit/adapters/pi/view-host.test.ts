import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createPiViewHost } from "../../../../src/adapters/pi/view-host.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../../../src/utils/logger.js";

const PAGE = ["   4 tokens  user:      │ [m9]  第一条消息"];

afterEach(() => {
  _resetForTesting();
});

describe("createPiViewHost", () => {
  it("appends the page as a zoo-view custom entry", () => {
    const appended: Array<{ customType: string; data?: unknown }> = [];
    const host = createPiViewHost((customType, data) => {
      appended.push({ customType, data });
    });

    host.present("sess-1", PAGE);

    assert.deepEqual(appended, [
      { customType: "zoo-view", data: { lines: PAGE } },
    ]);
  });

  it("drops the page without failing when appendEntry is absent", () => {
    const host = createPiViewHost();

    assert.doesNotThrow(() => host.present("s", PAGE));
  });

  it("swallows appendEntry failures and logs a warning", () => {
    const host = createPiViewHost(() => {
      throw new Error("session gone");
    });

    assert.doesNotThrow(() => host.present("s", PAGE));
    const logs = _getBufferForTesting().filter(
      (entry) => entry.event === "present_failed",
    );
    assert.equal(logs.length, 1);
  });
});
