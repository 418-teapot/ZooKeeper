import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  loadRuntimeFile,
  parseRuntimeFile,
  resolveRuntimeFilePath,
} from "../../../src/core/runtime-file.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../../src/utils/logger.js";
import { makeTmpDir } from "../../testkits/tmp.js";

const ORIG_RUNTIME_FILE = process.env.ZOO_RUNTIME_FILE;
const tmpDirs: string[] = [];

function createTmpDir(): string {
  const dir = makeTmpDir("zoo-runtime-file-test-");
  tmpDirs.push(dir);
  return dir;
}

function warnsOf(event: string): Array<Record<string, unknown>> {
  return _getBufferForTesting().filter((e) => e.event === event);
}

afterEach(() => {
  _resetForTesting();
  if (ORIG_RUNTIME_FILE === undefined) {
    delete process.env.ZOO_RUNTIME_FILE;
  } else {
    process.env.ZOO_RUNTIME_FILE = ORIG_RUNTIME_FILE;
  }
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveRuntimeFilePath", () => {
  it("falls back to ~/.zoo/runtime.json when ZOO_RUNTIME_FILE is unset or blank", () => {
    const expected = join(homedir(), ".zoo", "runtime.json");
    delete process.env.ZOO_RUNTIME_FILE;
    assert.equal(resolveRuntimeFilePath(), expected);

    process.env.ZOO_RUNTIME_FILE = "";
    assert.equal(resolveRuntimeFilePath(), expected);

    process.env.ZOO_RUNTIME_FILE = "   \t ";
    assert.equal(resolveRuntimeFilePath(), expected);
  });

  it("returns trimmed ZOO_RUNTIME_FILE when set to a non-empty path", () => {
    process.env.ZOO_RUNTIME_FILE = "  /tmp/custom-runtime.json  ";
    assert.equal(resolveRuntimeFilePath(), "/tmp/custom-runtime.json");
  });
});

describe("parseRuntimeFile", () => {
  it("parses a valid schemaVersion 2 payload without warnings", () => {
    const payload = {
      schemaVersion: 2,
      mode: "poly",
      profile: {
        agents: ["dolphin"],
        skills: [],
        hooks: [],
        tools: [],
        commands: [],
      },
      agents: { dolphin: { mode: "primary" } },
      runtime: {},
    };
    const parsed = parseRuntimeFile(JSON.stringify(payload), "/x/runtime.json");
    assert.deepEqual(parsed, payload);
    assert.equal(warnsOf("runtime_file_invalid").length, 0);
  });

  it("returns null and warns on malformed JSON", () => {
    assert.equal(parseRuntimeFile("{bad json", "/x/runtime.json"), null);
    const warns = warnsOf("runtime_file_invalid");
    assert.equal(warns.length, 1);
    assert.equal(warns[0].path, "/x/runtime.json");
    assert.equal(warns[0].reason, "malformed");
  });

  it("returns null and warns when root is not a plain object", () => {
    for (const raw of ["[]", '"poly"', "42", "null"]) {
      _resetForTesting();
      assert.equal(parseRuntimeFile(raw, "/x/runtime.json"), null);
      const warns = warnsOf("runtime_file_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].reason, "not-object");
    }
  });

  it("returns null and warns when schemaVersion is missing or not 2", () => {
    for (const payload of [
      { mode: "poly" },
      { schemaVersion: 1, mode: "poly" },
      { schemaVersion: "2", mode: "poly" },
      { schemaVersion: 3, mode: "poly" },
    ]) {
      _resetForTesting();
      assert.equal(
        parseRuntimeFile(JSON.stringify(payload), "/x/runtime.json"),
        null,
      );
      const warns = warnsOf("runtime_file_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].reason, "unsupported-schema");
    }
  });
});

describe("loadRuntimeFile", () => {
  it("loads a valid runtime.json from explicit path or ZOO_RUNTIME_FILE", () => {
    const dir = createTmpDir();
    const filePath = join(dir, "runtime.json");
    const payload = {
      schemaVersion: 2,
      mode: "mono",
      profile: {
        agents: ["dolphin"],
        skills: [],
        hooks: [],
        tools: [],
        commands: [],
      },
      agents: {},
      runtime: {},
    };
    writeFileSync(filePath, JSON.stringify(payload));

    assert.deepEqual(loadRuntimeFile(filePath), payload);
    process.env.ZOO_RUNTIME_FILE = filePath;
    assert.deepEqual(loadRuntimeFile(), payload);
    assert.equal(warnsOf("runtime_file_invalid").length, 0);
  });

  it("returns null and warns when the file is missing or unreadable", () => {
    const missing = join(createTmpDir(), "missing.json");
    assert.equal(loadRuntimeFile(missing), null);
    const warns = warnsOf("runtime_file_invalid");
    assert.equal(warns.length, 1);
    assert.equal(warns[0].path, missing);
    assert.equal(warns[0].reason, "unreadable");
  });
});
