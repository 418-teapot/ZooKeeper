import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { BEAVER_PROMPT } from "../../../src/agents/beaver.js";
import { buildDolphinPrompt } from "../../../src/agents/dolphin.js";
import { EAGLE_PROMPT } from "../../../src/agents/eagle.js";
import {
  detectEnvTools,
  ENV_TOOLS,
  envToolsRules,
} from "../../../src/agents/env-tools.js";
import { KIWI_PROMPT } from "../../../src/agents/kiwi.js";
import { LYNX_PROMPT } from "../../../src/agents/lynx.js";
import { buildMolaPrompt } from "../../../src/agents/mola.js";
import { SPIDER_PROMPT } from "../../../src/agents/spider.js";
import { makeTmpDir } from "../../testkits/tmp.js";

const tmpDirs: string[] = [];

function tmpDir(prefix = "zoo-env-tools"): string {
  const dir = makeTmpDir(prefix);
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
  tmpDirs.length = 0;
});

function makeExec(dir: string, name: string): void {
  const path = join(dir, name);
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, 0o755);
}

function makeNonExec(dir: string, name: string): void {
  const path = join(dir, name);
  writeFileSync(path, "");
  chmodSync(path, 0o644);
}

describe("detectEnvTools — rg", () => {
  it("reports rg present when an executable rg is on PATH", () => {
    const dir = tmpDir("zoo-env-tools");
    makeExec(dir, "rg");
    assert.equal(detectEnvTools(dir).rg, true);
  });

  it("reports rg absent when no rg exists", () => {
    const dir = tmpDir("zoo-env-tools");
    assert.equal(detectEnvTools(dir).rg, false);
  });

  it("reports rg absent when the rg file is not executable", () => {
    const dir = tmpDir("zoo-env-tools");
    makeNonExec(dir, "rg");
    assert.equal(detectEnvTools(dir).rg, false);
  });

  it("reports rg absent when rg is a directory", () => {
    const dir = tmpDir("zoo-env-tools");
    mkdirSync(join(dir, "rg"));
    assert.equal(detectEnvTools(dir).rg, false);
  });
});

describe("detectEnvTools — fd", () => {
  it("prefers fd over fdfind when both are executable", () => {
    const dir = tmpDir("zoo-env-tools");
    makeExec(dir, "fd");
    makeExec(dir, "fdfind");
    assert.equal(detectEnvTools(dir).fd, "fd");
  });

  it("reports fd when only fd is executable", () => {
    const dir = tmpDir("zoo-env-tools");
    makeExec(dir, "fd");
    assert.equal(detectEnvTools(dir).fd, "fd");
  });

  it("reports fdfind when only fdfind is executable", () => {
    const dir = tmpDir("zoo-env-tools");
    makeExec(dir, "fdfind");
    assert.equal(detectEnvTools(dir).fd, "fdfind");
  });

  it("reports null when neither is executable", () => {
    const dir = tmpDir("zoo-env-tools");
    makeNonExec(dir, "fd");
    makeNonExec(dir, "fdfind");
    assert.equal(detectEnvTools(dir).fd, null);
  });

  it("reports null when fd is a directory", () => {
    const dir = tmpDir("zoo-env-tools");
    mkdirSync(join(dir, "fd"));
    assert.equal(detectEnvTools(dir).fd, null);
  });
});

describe("detectEnvTools — PATH scanning", () => {
  it("scans every PATH entry", () => {
    const first = tmpDir("zoo-env-tools-a");
    const second = tmpDir("zoo-env-tools-b");
    makeExec(second, "rg");
    assert.equal(detectEnvTools(`${first}:${second}`).rg, true);
  });

  it("ignores missing directories and empty entries", () => {
    const dir = tmpDir("zoo-env-tools");
    const missing = join(dir, "does-not-exist");
    assert.deepEqual(detectEnvTools(`${missing}::${dir}`), {
      rg: false,
      fd: null,
    });
  });

  it("reports nothing for an empty PATH", () => {
    assert.deepEqual(detectEnvTools(""), { rg: false, fd: null });
  });
});

describe("ENV_TOOLS", () => {
  it("matches a fresh detection against the live process PATH", () => {
    assert.deepEqual(ENV_TOOLS, detectEnvTools());
  });
});

describe("envToolsRules", () => {
  it("defaults to the machine-level ENV_TOOLS constant", () => {
    assert.equal(envToolsRules(), envToolsRules(ENV_TOOLS));
  });

  it("emits two bullets, without a trailing newline, when both tools exist", () => {
    assert.equal(
      envToolsRules({ rg: true, fd: "fd" }),
      "- 搜索文本内容时使用 `rg`，**不得**使用 `grep`\n" +
        "- 查找文件时使用 `fd`，**不得**使用 `find`",
    );
  });

  it("emits only the rg bullet when fd is absent", () => {
    assert.equal(
      envToolsRules({ rg: true, fd: null }),
      "- 搜索文本内容时使用 `rg`，**不得**使用 `grep`",
    );
  });

  it("emits only the fd bullet when rg is absent", () => {
    assert.equal(
      envToolsRules({ rg: false, fd: "fd" }),
      "- 查找文件时使用 `fd`，**不得**使用 `find`",
    );
  });

  it("names fdfind when that is the detected command", () => {
    assert.equal(
      envToolsRules({ rg: false, fd: "fdfind" }),
      "- 查找文件时使用 `fdfind`，**不得**使用 `find`",
    );
  });

  it("returns an empty string when nothing applies", () => {
    assert.equal(envToolsRules({ rg: false, fd: null }), "");
  });
});

describe("agent prompt wiring", () => {
  const rules = envToolsRules();

  const POLY_AGENTS: readonly string[] = [
    "dolphin",
    "mola",
    "beaver",
    "lynx",
    "spider",
    "eagle",
    "kiwi",
  ];

  const MONO_AGENTS: readonly string[] = ["dolphin", "mola"];

  const prompts: Array<[string, string]> = [
    ["beaver", BEAVER_PROMPT],
    ["mola", buildMolaPrompt(POLY_AGENTS)],
    ["eagle", EAGLE_PROMPT],
    ["kiwi", KIWI_PROMPT],
    ["spider", SPIDER_PROMPT],
    ["lynx", LYNX_PROMPT],
    ["dolphin (poly)", buildDolphinPrompt(POLY_AGENTS)],
    ["dolphin (mono)", buildDolphinPrompt(MONO_AGENTS)],
  ];

  for (const [name, prompt] of prompts) {
    it(`${name} prompt embeds the env-tools rules`, {
      skip: rules === "",
    }, () => {
      assert.ok(
        prompt.includes(rules),
        `${name} prompt must embed the env-tools rules`,
      );
    });
  }
});
