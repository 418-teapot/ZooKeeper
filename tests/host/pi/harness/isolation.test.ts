import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildChildEnv, createIsolatedRoot } from "./isolation.js";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

const DEVELOPER_ENV = {
  HOME: "/home/developer",
  PATH: "/usr/local/bin:/usr/bin",
  LANG: "zh_CN.UTF-8",
  ANTHROPIC_API_KEY: "sk-ant-secret",
  OPENAI_API_KEY: "sk-openai-secret",
  HTTP_PROXY: "http://proxy.internal:3128",
  PI_CODING_AGENT_DIR: "/home/developer/.pi/agent",
  ZOO_PI_DATA_DIR: "/home/developer/.pi/agent",
  ZOO_RUNTIME_FILE: "/home/developer/.zoo/runtime.json",
};

describe("createIsolatedRoot", () => {
  test("creates one fresh root per scenario with owned directories", () => {
    const first = createIsolatedRoot({ repoRoot: REPO_ROOT, scenario: "a" });
    const second = createIsolatedRoot({ repoRoot: REPO_ROOT, scenario: "a" });
    try {
      expect(first.root).not.toBe(second.root);
      for (const dir of [
        first.home,
        first.agentDir,
        first.sessionDir,
        first.workDir,
        first.artifactsDir,
      ]) {
        expect(existsSync(dir)).toBe(true);
        expect(dir.startsWith(first.root)).toBe(true);
      }
      expect(first.runtimeFilePath).toBe(
        join(first.home, ".zoo", "runtime.json"),
      );
      expect(existsSync(first.runtimeFilePath)).toBe(true);
      const settings = JSON.parse(
        readFileSync(join(first.agentDir, "settings.json"), "utf8"),
      ) as { extensions?: string[] };
      expect(settings.extensions?.length).toBe(2);
      const [zooEntry, probeEntry] = settings.extensions ?? [];
      expect(zooEntry?.startsWith(first.repoRoot)).toBe(true);
      expect(zooEntry?.endsWith(join("src", "pi.ts"))).toBe(true);
      expect(probeEntry?.startsWith(first.repoRoot)).toBe(true);
      expect(probeEntry?.endsWith(join("extension", "probe-entry.ts"))).toBe(
        true,
      );
      expect(existsSync(zooEntry ?? "")).toBe(true);
      expect(existsSync(probeEntry ?? "")).toBe(true);
      expect(first.zooEntryPath).toBe(zooEntry);
      expect(first.probeEntryPath).toBe(probeEntry);
    } finally {
      rmSync(first.root, { recursive: true, force: true });
      rmSync(second.root, { recursive: true, force: true });
    }
  });

  test("overrides runtime.subagent.timeout in runtime.json without copying repo", () => {
    const repoConfig = readFileSync(join(REPO_ROOT, "config.toml"), "utf8");
    const isolated = createIsolatedRoot({
      repoRoot: REPO_ROOT,
      scenario: "f",
      subagentTimeoutSeconds: 2,
    });
    try {
      expect(isolated.zooEntryPath).toBe(join(REPO_ROOT, "src", "pi.ts"));
      expect(existsSync(join(isolated.root, "zoo"))).toBe(false);
      const state = JSON.parse(
        readFileSync(isolated.runtimeFilePath, "utf8"),
      ) as {
        schemaVersion: number;
        runtime: { subagent?: { timeout?: number } };
      };
      expect(state.schemaVersion).toBe(2);
      expect(state.runtime.subagent?.timeout).toBe(2);
      expect(readFileSync(join(REPO_ROOT, "config.toml"), "utf8")).toBe(
        repoConfig,
      );
    } finally {
      rmSync(isolated.root, { recursive: true, force: true });
    }
  });

  test("works on a minimal fake repo config without .env", () => {
    const fakeRepo = mkdtempSync(join(tmpdir(), "zoo-fake-repo-"));
    try {
      mkdirSync(join(fakeRepo, "src"), { recursive: true });
      writeFileSync(join(fakeRepo, "src", "pi.ts"), "// entry\n");
      writeFileSync(
        join(fakeRepo, "config.toml"),
        "[runtime.subagent]\ntimeout = 60\n",
      );

      const isolated = createIsolatedRoot({
        repoRoot: fakeRepo,
        scenario: "minimal",
        subagentTimeoutSeconds: 2,
      });
      try {
        const state = JSON.parse(
          readFileSync(isolated.runtimeFilePath, "utf8"),
        ) as {
          schemaVersion: number;
          mode: string;
          runtime: { subagent?: { timeout?: number } };
        };
        expect(state.schemaVersion).toBe(2);
        expect(state.mode).toBe("poly");
        expect(state.runtime.subagent?.timeout).toBe(2);
      } finally {
        rmSync(isolated.root, { recursive: true, force: true });
      }
    } finally {
      rmSync(fakeRepo, { recursive: true, force: true });
    }
  });

  test("writes models.json and runtime.json without legacy mode.json or agents.json", () => {
    const isolated = createIsolatedRoot({ repoRoot: REPO_ROOT, scenario: "b" });
    try {
      const models = JSON.parse(
        readFileSync(join(isolated.agentDir, "models.json"), "utf8"),
      ) as { providers: Record<string, { api: string }> };
      expect(models.providers.e2e?.api).toBe("e2e-opaque");

      const state = JSON.parse(
        readFileSync(isolated.runtimeFilePath, "utf8"),
      ) as {
        schemaVersion: number;
        mode: string;
        profile: { agents: string[] };
        agents: Record<
          string,
          { model?: { provider: string; id: string; kind: string } }
        >;
      };
      expect(state.schemaVersion).toBe(2);
      expect(state.mode).toBe("poly");
      expect(state.profile.agents.includes("dolphin")).toBe(true);
      expect(state.agents.lynx?.model).toEqual({
        provider: "e2e",
        key: "deterministic",
        id: "deterministic",
        kind: "custom",
        thinking: null,
      });
      expect(existsSync(join(isolated.agentDir, "agents.json"))).toBe(false);
      expect(existsSync(join(isolated.home, ".zoo", "mode.json"))).toBe(false);
    } finally {
      rmSync(isolated.root, { recursive: true, force: true });
    }
  });
});

describe("buildChildEnv", () => {
  test("drops developer credentials, proxy and real pi/zoo locations", () => {
    const isolated = createIsolatedRoot({ repoRoot: REPO_ROOT, scenario: "c" });
    try {
      const env = buildChildEnv(DEVELOPER_ENV, isolated, {
        ZOO_E2E_TRACE: isolated.tracePath,
      });
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.HTTP_PROXY).toBeUndefined();
      expect(env.HOME).toBe(isolated.home);
      expect(env.PI_CODING_AGENT_DIR).toBe(isolated.agentDir);
      expect(env.PI_CODING_AGENT_SESSION_DIR).toBe(isolated.sessionDir);
      expect(env.ZOO_PI_DATA_DIR).toBe(isolated.agentDir);
      expect(env.ZOO_RUNTIME_FILE).toBe(isolated.runtimeFilePath);
      expect(env.PATH).toBe(DEVELOPER_ENV.PATH);
      expect(env.PI_OFFLINE).toBe("1");
      expect(env.PI_SKIP_VERSION_CHECK).toBe("1");
      expect(env.PI_TELEMETRY).toBe("0");
    } finally {
      rmSync(isolated.root, { recursive: true, force: true });
    }
  });

  test("ignores harness keys that a caller tries to override", () => {
    const isolated = createIsolatedRoot({ repoRoot: REPO_ROOT, scenario: "d" });
    try {
      const env = buildChildEnv(DEVELOPER_ENV, isolated, {
        HOME: "/tmp/elsewhere",
        ZOO_RUNTIME_FILE: "/tmp/other-runtime.json",
        PI_OFFLINE: "0",
      });
      expect(env.HOME).toBe(isolated.home);
      expect(env.ZOO_RUNTIME_FILE).toBe(isolated.runtimeFilePath);
      expect(env.PI_OFFLINE).toBe("1");
    } finally {
      rmSync(isolated.root, { recursive: true, force: true });
    }
  });

  test("keeps no inherited key beyond the documented allowlist", () => {
    const isolated = createIsolatedRoot({ repoRoot: REPO_ROOT, scenario: "e" });
    try {
      const env = buildChildEnv(DEVELOPER_ENV, isolated, {
        ZOO_E2E_TRACE: isolated.tracePath,
      });
      const allowed = new Set([
        "PATH",
        "LANG",
        "HOME",
        "PI_CODING_AGENT_DIR",
        "PI_CODING_AGENT_SESSION_DIR",
        "ZOO_PI_DATA_DIR",
        "ZOO_RUNTIME_FILE",
        "PI_OFFLINE",
        "PI_SKIP_VERSION_CHECK",
        "PI_TELEMETRY",
        "ZOO_E2E_TRACE",
      ]);
      for (const key of Object.keys(env)) expect(allowed.has(key)).toBe(true);
    } finally {
      rmSync(isolated.root, { recursive: true, force: true });
    }
  });
});
