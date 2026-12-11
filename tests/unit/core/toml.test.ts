import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "../../../vendor/smol-toml/index.js";

const CONFIG_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../config.toml",
);

describe("vendor smol-toml — config.toml runtime & profiles sections", () => {
  const parsed = parse(readFileSync(CONFIG_PATH, "utf-8"));

  it("extracts the poly profile lists", () => {
    const poly = (parsed.profiles as any).poly;
    assert.deepEqual(poly.agents, [
      "dolphin",
      "mola",
      "beaver",
      "lynx",
      "spider",
      "eagle",
      "kiwi",
    ]);
    assert.deepEqual(poly.skills, [
      "auto-debug",
      "beaver-tdd",
      "code-review",
      "compress-usage",
      "explain",
      "first-principles",
      "git-commit",
      "grill",
      "kiwi-distill",
      "kiwi-verify",
      "mola-plan",
      "wiki-ingest",
      "wiki-query",
      "wiki-verify",
    ]);
    assert.deepEqual(poly.hooks, [
      "auto-debug",
      "context-pruning",
      "direct-work-nudge",
      "json-error-nudge",
      "post-subagent-nudge",
      "reply-strip",
      "subagent-delegation",
      "subagent-prompt",
      "todo-continuation",
    ]);
    assert.deepEqual(poly.tools, [
      "ask",
      "compress",
      "decompress",
      "fetch",
      "subagent",
      "todo",
    ]);
    assert.deepEqual(poly.commands, ["go", "switch", "debug", "view"]);
  });

  it("extracts the mono profile lists", () => {
    const mono = (parsed.profiles as any).mono;
    assert.deepEqual(mono.agents, ["dolphin", "mola"]);
    assert.deepEqual(mono.skills, [
      "auto-debug",
      "compress-usage",
      "explain",
      "first-principles",
      "git-commit",
      "grill",
      "mola-plan",
      "wiki-query",
    ]);
    assert.deepEqual(mono.hooks, [
      "auto-debug",
      "context-pruning",
      "json-error-nudge",
      "reply-strip",
      "todo-continuation",
    ]);
    assert.deepEqual(mono.tools, [
      "ask",
      "compress",
      "decompress",
      "fetch",
      "todo",
    ]);
    assert.deepEqual(mono.commands, ["go", "switch", "debug", "view"]);
  });

  it("extracts the validation / context / logging sections", () => {
    const runtime = parsed.runtime as any;
    assert.deepEqual(runtime.validation, {
      context_word_limit: 200,
      prompt_word_limit: 500,
    });
    assert.equal(runtime.context.active_messages, 20);
    assert.equal(runtime.context.active_tokens, 20000);
    assert.equal(runtime.context.dedup.threshold_context, 100000);
    assert.deepEqual(runtime.context.dedup.protected_tools, []);
    assert.equal(runtime.context.compress.max_ranges, 8);
    assert.equal(runtime.context.compress.active_tokens, undefined);
    assert.equal(runtime.continuation.max_wakes, 3);
    assert.equal(runtime.context.nudge.min_context, "60%");
    assert.deepEqual(runtime.logging, {
      max_file_size_mb: 5,
      max_backups: 2,
      retention_days: 7,
    });
    assert.deepEqual(runtime.fetch, {
      timeout: 30,
      max_timeout: 300,
      max_response_mb: 5,
      max_redirects: 10,
    });
  });

  it("extracts quoted provider model keys (dotted table segments)", () => {
    const toml = [
      '[providers.Dummy.models."dummy-small"]',
      "reasoning = true",
      "",
      '[providers.Dummy.models."dummy-small".limit]',
      "context = 1000000",
      "",
      '[providers.Other.models."dummy-large"]',
      "reasoning = true",
    ].join("\n");
    const parsed = parse(toml);
    const provider = (parsed.providers as any).Dummy;
    const other = (parsed.providers as any).Other;
    assert.equal(provider.models["dummy-small"].reasoning, true);
    assert.equal(provider.models["dummy-small"].limit.context, 1000000);
    assert.equal(other.models["dummy-large"].reasoning, true);
  });
});

describe("vendor smol-toml — multi-line arrays", () => {
  it("parses multi-line arrays with comments, blank lines, and trailing commas", () => {
    const toml = [
      "[profiles.poly]",
      "agents = [  # opening comment",
      '  "dolphin",  # trailing comment',
      "",
      '  "mola",',
      "  # pure comment line",
      '  "beaver",',
      "]",
      "skills = [",
      '  "beaver-tdd",',
      '  "code-review",',
      "]",
      "tools = [",
      "]",
      'single = [ "one" ]',
    ].join("\n");
    const parsed = parse(toml);
    const poly = (parsed.profiles as any).poly;
    assert.deepEqual(poly.agents, ["dolphin", "mola", "beaver"]);
    assert.deepEqual(poly.skills, ["beaver-tdd", "code-review"]);
    assert.deepEqual(poly.tools, []);
    assert.deepEqual(poly.single, ["one"]);
  });
});
