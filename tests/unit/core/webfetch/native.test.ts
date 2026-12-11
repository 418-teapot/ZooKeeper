import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  htmlConverterCandidatePaths,
  loadHtmlConverter,
  loadHtmlConverterFrom,
} from "../../../../src/core/webfetch/native.js";

const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);

const FAKE_ROOT = "/repo";

const realCandidates = htmlConverterCandidatePaths();

const nativeAvailable = realCandidates.some((path) => existsSync(path));

const NOT_A_MODULE = resolve(REPO_ROOT, "src/core/webfetch/native.ts");

describe("htmlConverterCandidatePaths", () => {
  it("returns the single flat addon path", () => {
    const paths = htmlConverterCandidatePaths({ root: FAKE_ROOT });
    assert.deepEqual(paths, ["/repo/build/zweb/zweb.node"]);
  });

  it("defaults to this repository root", () => {
    const paths = htmlConverterCandidatePaths();
    assert.deepEqual(paths, [`${REPO_ROOT}/build/zweb/zweb.node`]);
  });
});

describe("loadHtmlConverterFrom", () => {
  it("returns null for an empty candidate list", () => {
    assert.equal(loadHtmlConverterFrom([]), null);
  });

  it("returns null when no candidate exists", () => {
    const paths = htmlConverterCandidatePaths({
      root: "/nonexistent-native-root",
    });
    assert.equal(loadHtmlConverterFrom(paths), null);
  });

  it("returns null for an existing but unloadable file", () => {
    assert.equal(existsSync(NOT_A_MODULE), true);
    assert.equal(loadHtmlConverterFrom([NOT_A_MODULE]), null);
  });
});

describe("loadHtmlConverter", () => {
  it("loads this machine's native converter and converts HTML", () => {
    if (!nativeAvailable) return;

    const converter = loadHtmlConverter();
    assert.ok(converter, "expected the native addon to load");
    const markdown = converter("<h1>x</h1>");
    assert.match(markdown, /# x/);
  });

  it("falls through a broken candidate to a working one", () => {
    if (!nativeAvailable) return;

    const converter = loadHtmlConverterFrom([NOT_A_MODULE, ...realCandidates]);
    assert.ok(converter, "expected a later candidate to load");
    assert.match(converter("<h1>x</h1>"), /# x/);
  });
});
