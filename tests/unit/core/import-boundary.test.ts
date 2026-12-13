import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../src");

const HOST_AGNOSTIC_DIRS = [
  "core",
  "tools",
  "hooks",
  "commands",
  "agents",
  "skills",
];

const HOST_PACKAGE_PREFIXES = [
  "@earendil-works/",
  "@opencode-ai/",
  "@opencode/",
  "@opentui/",
];

const IMPORT_EXPORT_PATTERN =
  /(?:import|export)\s+(?:type\s+)?(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/g;

const IMPORT_REQUIRE_PATTERN =
  /import\s+(?:type\s+)?[\w$]+\s*=\s*require\(\s*["']([^"']+)["']\s*\)/g;

function stripLineComments(content: string): string {
  return content.replace(/\/\/.*$/gm, "");
}

function isHostSpecifier(specifier: string): boolean {
  if (specifier.includes("/adapters/")) return true;
  if (specifier === "solid-js" || specifier.startsWith("solid-js/")) {
    return true;
  }
  return HOST_PACKAGE_PREFIXES.some((prefix) => specifier.startsWith(prefix));
}

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);

    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts")
    ) {
      files.push(fullPath);
    }
  }

  return files;
}

test("host-agnostic layers never import adapters or host packages", () => {
  const violations: Array<{ file: string; specifier: string }> = [];

  for (const layer of HOST_AGNOSTIC_DIRS) {
    for (const file of collectSourceFiles(join(SRC_DIR, layer))) {
      const content = stripLineComments(readFileSync(file, "utf-8"));

      for (const pattern of [IMPORT_EXPORT_PATTERN, IMPORT_REQUIRE_PATTERN]) {
        for (const match of content.matchAll(pattern)) {
          const specifier = match[1];
          if (specifier !== undefined && isHostSpecifier(specifier)) {
            violations.push({ file, specifier });
          }
        }
      }
    }
  }

  assert.strictEqual(
    violations.length,
    0,
    `host-agnostic layers must not import adapters or host packages:\n${violations
      .map((v) => `  ${v.file}: ${v.specifier}`)
      .join("\n")}`,
  );
});

test("import-equals require specifiers are matched", () => {
  const source = 'import x = require("@earendil-works/x")';
  const specifiers = [...source.matchAll(IMPORT_REQUIRE_PATTERN)].map(
    (match) => match[1],
  );
  assert.deepEqual(specifiers, ["@earendil-works/x"]);
  assert.equal(isHostSpecifier("@earendil-works/x"), true);
});

test("opencode v2 packages are recognized as host specifiers", () => {
  assert.equal(isHostSpecifier("@opencode/plugin"), true);
  assert.equal(isHostSpecifier("@opencode/sdk"), true);
});
