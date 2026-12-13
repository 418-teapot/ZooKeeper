import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  cpSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import type {
  AntigravityCompileInput,
  BundlePlan,
} from "../../../src/antigravity.js";

export type CheckStatus = "pass" | "fail" | "info";

export interface CheckResult {
  scenario: string;
  id: string;
  title: string;
  status: CheckStatus;
  detail: string;
  evidence: string[];
}

export interface CheckInput {
  id: string;
  title: string;
  status: CheckStatus | boolean;
  detail: string;
  evidence?: string | string[];
}

/** Collects assertions and diagnostic notes for one scenario. */
export class CheckSink {
  readonly scenario: string;
  readonly checks: CheckResult[] = [];

  constructor(scenario: string) {
    this.scenario = scenario;
  }

  add(input: CheckInput): CheckResult {
    const status: CheckStatus =
      input.status === true
        ? "pass"
        : input.status === false
          ? "fail"
          : input.status;
    const evidence =
      input.evidence === undefined
        ? []
        : Array.isArray(input.evidence)
          ? input.evidence
          : [input.evidence];
    const check: CheckResult = {
      scenario: this.scenario,
      id: input.id,
      title: input.title,
      status,
      detail: input.detail,
      evidence,
    };
    this.checks.push(check);
    return check;
  }

  get failed(): boolean {
    return this.checks.some((check) => check.status === "fail");
  }
}

export interface ScenarioReport {
  id: string;
  title: string;
  risk: string;
  durationMs: number;
  status: "pass" | "fail";
  artifactsDir: string | null;
  checks: CheckResult[];
  error?: string;
}

export interface SuiteReport {
  host: { agyBinary: string };
  scenarios: ScenarioReport[];
  totals: { pass: number; fail: number; info: number };
  durationMs: number;
}

export interface CliOptions {
  scenarios: string[];
  keep: boolean;
  list: boolean;
  verbose: boolean;
  help: boolean;
}

/** Error raised for CLI usage or missing host binary failures. */
export class HarnessError extends Error {
  readonly detail?: string;

  constructor(message: string, detail?: string) {
    super(message);
    this.name = "HarnessError";
    this.detail = detail;
  }
}

/** Renders CLI usage instructions in Chinese. */
export function renderUsage(): string {
  return [
    "用法：bun tests/host/antigravity/run.ts [选项] [场景 id …]",
    "",
    "选项：",
    "  --scenario <id>  只运行指定场景，可重复",
    "  --list           列出场景 id、标题与风险",
    "  --keep           成功后也保留临时目录与产物",
    "  --verbose        展开每个场景的完整诊断（默认只列出失败检查）",
    "  --help, -h       显示本帮助",
  ].join("\n");
}

function assertKnown(value: string, scenarioIds: readonly string[]): string {
  if (!scenarioIds.includes(value)) {
    throw new HarnessError(
      `未知场景：${value}`,
      `可用：${scenarioIds.join(", ")}`,
    );
  }
  return value;
}

/** Parses CLI arguments against the registered scenario identifiers. */
export function parseArgs(
  argv: string[],
  scenarioIds: readonly string[],
): CliOptions {
  if (scenarioIds.length === 0) {
    throw new HarnessError("没有可运行的场景");
  }
  const selected = new Set<string>();
  let keep = false;
  let list = false;
  let verbose = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] as string;
    if (argument === "--keep") {
      keep = true;
      continue;
    }
    if (argument === "--verbose") {
      verbose = true;
      continue;
    }
    if (argument === "--list") {
      list = true;
      continue;
    }
    if (argument === "--help" || argument === "-h") {
      help = true;
      continue;
    }
    if (argument === "--scenario") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new HarnessError("--scenario 缺少场景 id");
      }
      selected.add(assertKnown(value, scenarioIds));
      index += 1;
      continue;
    }
    if (argument.startsWith("-")) {
      throw new HarnessError(`未知参数：${argument}`);
    }
    selected.add(assertKnown(argument, scenarioIds));
  }

  const scenarios =
    selected.size === 0
      ? [...scenarioIds]
      : scenarioIds.filter((id) => selected.has(id));
  return { scenarios, keep, list, verbose, help };
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolves the `agy` binary on `PATH` or throws `HarnessError`. */
export function resolveAgyBinary(path = process.env.PATH ?? ""): string {
  for (const entry of path.split(delimiter)) {
    if (entry === "") continue;
    const candidate = join(entry, "agy");
    if (isExecutableFile(candidate)) return candidate;
  }
  throw new HarnessError("PATH 中未找到可执行的 agy", `PATH=${path}`);
}

/** Builds an isolated environment that redirects HOME/XDG into `homeDir`. */
export function isolatedEnv(homeDir: string): NodeJS.ProcessEnv {
  mkdirSync(homeDir, { recursive: true });
  return {
    ...process.env,
    HOME: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_DATA_HOME: join(homeDir, ".local", "share"),
  };
}

/** Invokes `bun run src/antigravity.ts` with JSON on stdin. */
export function runCompileEntrypoint(
  repoRoot: string,
  payload: AntigravityCompileInput,
  env: NodeJS.ProcessEnv,
): { status: number | null; stdout: string; stderr: string } {
  const entry = join(repoRoot, "src", "antigravity.ts");
  const res = spawnSync("bun", ["run", entry], {
    input: JSON.stringify(payload),
    encoding: "utf-8",
    env,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

/** Materializes compiled bundle writes, skill copies, and optional MCP config. */
export function materializePlugin(
  pluginDir: string,
  plan: BundlePlan,
  mcpServers?: Record<string, unknown>,
): void {
  mkdirSync(pluginDir, { recursive: true });
  for (const [relPath, content] of Object.entries(plan.writes)) {
    const dest = join(pluginDir, relPath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, "utf-8");
  }
  for (const [relPath, srcPath] of Object.entries(plan.copies)) {
    const dest = join(pluginDir, relPath);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(srcPath, dest, { recursive: true });
  }
  if (mcpServers !== undefined) {
    writeFileSync(
      join(pluginDir, "mcp_config.json"),
      `${JSON.stringify({ mcpServers }, null, 2)}\n`,
      "utf-8",
    );
  }
}

/** Aggregates per-scenario results into a suite summary. */
export function summarize(input: {
  agyBinary: string;
  scenarios: ScenarioReport[];
  durationMs: number;
}): SuiteReport {
  const checks = input.scenarios.flatMap((scenario) => scenario.checks);
  return {
    host: { agyBinary: input.agyBinary },
    scenarios: input.scenarios,
    totals: {
      pass: checks.filter((check) => check.status === "pass").length,
      fail: checks.filter((check) => check.status === "fail").length,
      info: checks.filter((check) => check.status === "info").length,
    },
    durationMs: input.durationMs,
  };
}

/** Formats milliseconds into a compact human-readable duration. */
export function formatDuration(ms: number): string {
  return ms < 1_000 ? `${Math.round(ms)}ms` : `${(ms / 1_000).toFixed(2)}s`;
}

/** Returns 0 when all scenarios and checks pass, otherwise 1. */
export function suiteExitCode(report: SuiteReport): number {
  const failed = report.scenarios.some(
    (scenario) => scenario.status === "fail",
  );
  return failed || report.totals.fail > 0 ? 1 : 0;
}

/** Returns whether temporary artifacts should be kept on disk. */
export function shouldRetainArtifacts(
  report: SuiteReport,
  keep: boolean,
): boolean {
  return keep || suiteExitCode(report) !== 0;
}

/** Renders the suite summary report for stdout. */
export function renderReport(
  report: SuiteReport,
  options: { verbose: boolean },
): string {
  return options.verbose
    ? renderVerboseReport(report)
    : renderQuietReport(report);
}

/** Renders the artifact retention notice when applicable. */
export function renderArtifactNotice(options: {
  report: SuiteReport;
  keep: boolean;
  summaryPath: string;
  verbose: boolean;
}): string {
  if (!shouldRetainArtifacts(options.report, options.keep)) {
    return options.verbose
      ? "本次全部通过：临时目录已清理，报告见上方控制台输出。"
      : "";
  }
  const lines = [`产物与报告：${options.summaryPath}`];
  if (!options.verbose) {
    const roots = options.report.scenarios
      .map((scenario) => scenario.artifactsDir)
      .filter((root): root is string => root !== null);
    if (roots.length > 0) lines.push(`场景目录：${roots.join("、")}`);
  }
  return lines.join("\n");
}

function renderTotals(report: SuiteReport, withInfo: boolean): string {
  const passed = report.scenarios.filter(
    (scenario) => scenario.status === "pass",
  ).length;
  const info = withInfo ? ` / ${report.totals.info} 信息` : "";
  return (
    `场景 ${passed} 通过 / ${report.scenarios.length - passed} 失败 · ` +
    `断言 ${report.totals.pass} 通过 / ${report.totals.fail} 失败${info}`
  );
}

function renderQuietReport(report: SuiteReport): string {
  const lines: string[] = [];
  for (const scenario of report.scenarios) {
    if (scenario.status !== "fail") continue;
    const failed = scenario.checks.filter((check) => check.status === "fail");
    for (const check of failed) {
      lines.push(`✗ [${scenario.id}] ${check.id} ${check.title}`);
      if (check.detail !== "") lines.push(`   ${check.detail}`);
    }
    if (
      scenario.error !== undefined &&
      !failed.some((check) => check.detail === scenario.error)
    ) {
      lines.push(`✗ [${scenario.id}] 异常：${scenario.error}`);
    }
  }
  if (lines.length > 0) lines.push("");
  lines.push(renderTotals(report, false));
  lines.push(`总耗时：${formatDuration(report.durationMs)}`);
  return lines.join("\n");
}

function renderVerboseReport(report: SuiteReport): string {
  const lines: string[] = [`宿主 agy：${report.host.agyBinary}`, ""];
  report.scenarios.forEach((scenario, index) => {
    const status = scenario.status === "pass" ? "通过" : "失败";
    lines.push(
      `[${index + 1}/${report.scenarios.length}] ${scenario.id} — ` +
        `${scenario.title} · ${status} (${formatDuration(scenario.durationMs)})`,
    );
    lines.push(`     风险：${scenario.risk}`);
    if (scenario.error !== undefined) {
      lines.push(`     异常：${scenario.error}`);
    }
    for (const check of scenario.checks) {
      const marker =
        check.status === "pass" ? "✓" : check.status === "fail" ? "✗" : "i";
      lines.push(`     ${marker} ${check.id} ${check.title}`);
      lines.push(`       ${check.detail}`);
      if (check.evidence.length > 0) {
        lines.push(`       证据：${check.evidence.join("、")}`);
      }
    }
    if (scenario.artifactsDir !== null) {
      lines.push(`     产物：${scenario.artifactsDir}`);
    }
  });
  if (report.scenarios.length > 0) lines.push("");
  lines.push(renderTotals(report, true));
  lines.push(`总耗时：${formatDuration(report.durationMs)}`);
  return lines.join("\n");
}
