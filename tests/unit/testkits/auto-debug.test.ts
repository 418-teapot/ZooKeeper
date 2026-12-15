import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ZDEBUG_BINARY } from "../../testkits/auto-debug.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

describe("ZDEBUG_BINARY", () => {
  it("resolves to build/bin/zdebug under the repository root", () => {
    assert.equal(ZDEBUG_BINARY, resolve(REPO_ROOT, "build/bin/zdebug"));
  });
});
