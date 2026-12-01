import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const PROVIDER_ID = "e2e";

export const PROVIDER_API = "e2e-opaque";

export const MODEL_ID = "deterministic";

export const MODEL_REF = `${PROVIDER_ID}/${MODEL_ID}`;

export const ZOO_MODE = "poly";

const INHERITED_KEYS = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ"] as const;

const HARNESS_OWNED_KEYS = new Set([
  "HOME",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "ZOO_PI_DATA_DIR",
  "PI_OFFLINE",
  "PI_SKIP_VERSION_CHECK",
  "PI_TELEMETRY",
]);

export interface IsolatedRoot {
  repoRoot: string;
  scenario: string;
  root: string;
  home: string;
  agentDir: string;
  sessionDir: string;
  workDir: string;
  artifactsDir: string;
  tracePath: string;
  zooEntryPath: string;
  probeEntryPath: string;
}

function slug(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-");
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function createIsolatedRoot(options: {
  repoRoot: string;
  scenario: string;
  baseDir?: string;
  subagentTimeoutSeconds?: number;
}): IsolatedRoot {
  const { repoRoot, scenario } = options;
  const parent = options.baseDir ?? tmpdir();
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, `zookeeper-pi-e2e-${slug(scenario)}-`));
  const home = join(root, "home");
  const agentDir = join(home, ".pi", "agent");
  const sessionDir = join(agentDir, "sessions");
  const workDir = join(root, "work");
  const artifactsDir = join(root, "artifacts");
  for (const dir of [agentDir, sessionDir, workDir, artifactsDir]) {
    mkdirSync(dir, { recursive: true });
  }
  const zooEntryPath =
    options.subagentTimeoutSeconds === undefined
      ? join(repoRoot, "src", "pi.ts")
      : createZooCopy(repoRoot, root, options.subagentTimeoutSeconds);
  const probeEntryPath = join(
    repoRoot,
    "tests",
    "host",
    "pi",
    "harness",
    "extension",
    "probe-entry.ts",
  );

  writeJson(join(agentDir, "settings.json"), {
    defaultProvider: PROVIDER_ID,
    defaultModel: MODEL_ID,
    defaultThinkingLevel: "off",
    defaultTools: [],
    extensions: [zooEntryPath, probeEntryPath],
    quietStartup: true,
    retry: { enabled: false },
    compaction: { enabled: false },
  });

  writeJson(join(agentDir, "models.json"), {
    providers: {
      [PROVIDER_ID]: {
        name: "E2E Deterministic",
        baseUrl: "http://127.0.0.1:9/e2e",
        api: PROVIDER_API,
        apiKey: "e2e-dummy",
        models: [
          {
            id: MODEL_ID,
            name: MODEL_ID,
            api: PROVIDER_API,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 8192,
          },
        ],
      },
    },
  });

  const childModel = { provider: PROVIDER_ID, model: MODEL_ID };
  writeJson(join(agentDir, "agents.json"), {
    agents: {
      lynx: childModel,
      beaver: childModel,
      spider: childModel,
    },
  });

  writeJson(join(home, ".zoo", "mode.json"), { mode: ZOO_MODE });

  return {
    repoRoot,
    scenario,
    root,
    home,
    agentDir,
    sessionDir,
    workDir,
    artifactsDir,
    tracePath: join(artifactsDir, "trace.jsonl"),
    zooEntryPath,
    probeEntryPath,
  };
}

const SHARED_INPUTS = [
  "node_modules",
  "vendor",
  "skills",
  "release",
  "tools",
] as const;

function withSubagentTimeout(text: string, seconds: number): string {
  const header = "[zoo.subagent]";
  const start = text.indexOf(header);
  if (start < 0) return `${text}${header}\ntimeout = ${seconds}\n`;
  const bodyStart = text.indexOf("\n", start) + 1;
  const nextSection = text.indexOf("\n[", bodyStart);
  const bodyEnd = nextSection < 0 ? text.length : nextSection;
  const body = text.slice(bodyStart, bodyEnd);
  const replaced = /^timeout\s*=.*$/m.test(body)
    ? body.replace(/^timeout\s*=.*$/m, `timeout = ${seconds}`)
    : `timeout = ${seconds}\n${body}`;
  return `${text.slice(0, bodyStart)}${replaced}${text.slice(bodyEnd)}`;
}

function createZooCopy(
  repoRoot: string,
  root: string,
  subagentTimeoutSeconds: number,
): string {
  const zooDir = join(root, "zoo");
  mkdirSync(zooDir, { recursive: true });
  cpSync(join(repoRoot, "src"), join(zooDir, "src"), { recursive: true });
  copyFileSync(join(repoRoot, "package.json"), join(zooDir, "package.json"));
  const config = readFileSync(join(repoRoot, "config.toml"), "utf8");
  writeFileSync(
    join(zooDir, "config.toml"),
    withSubagentTimeout(config, subagentTimeoutSeconds),
  );
  for (const input of SHARED_INPUTS) {
    const target = join(repoRoot, input);
    if (existsSync(target)) {
      symlinkSync(target, join(zooDir, input), "dir");
    }
  }
  return join(zooDir, "src", "pi.ts");
}

export function buildChildEnv(
  base: Record<string, string | undefined>,
  isolated: IsolatedRoot,
  extra: Record<string, string> = {},
): Record<string, string> {
  // Only allowlisted keys cross; spreading base leaks the real HOME, ~/.pi.
  const env: Record<string, string> = {};
  for (const key of INHERITED_KEYS) {
    const value = base[key];
    if (typeof value === "string" && value !== "") env[key] = value;
  }
  Object.assign(env, {
    HOME: isolated.home,
    PI_CODING_AGENT_DIR: isolated.agentDir,
    PI_CODING_AGENT_SESSION_DIR: isolated.sessionDir,
    ZOO_PI_DATA_DIR: isolated.agentDir,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
  });
  for (const [key, value] of Object.entries(extra)) {
    if (HARNESS_OWNED_KEYS.has(key)) continue;
    env[key] = value;
  }
  return env;
}
