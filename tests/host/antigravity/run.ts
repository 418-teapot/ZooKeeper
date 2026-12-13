import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CheckSink,
  formatDuration,
  HarnessError,
  isolatedEnv,
  parseArgs,
  renderArtifactNotice,
  renderReport,
  renderUsage,
  resolveAgyBinary,
  type ScenarioReport,
  shouldRetainArtifacts,
  suiteExitCode,
  summarize,
} from "./harness.js";
import { SCENARIOS } from "./scenarios.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

async function main(): Promise<number> {
  const options = parseArgs(
    process.argv.slice(2),
    SCENARIOS.map((s) => s.id),
  );
  if (options.help) {
    console.log(renderUsage());
    return 0;
  }
  if (options.list) {
    for (const scenario of SCENARIOS) {
      console.log(`${scenario.id}\t${scenario.title}\t风险：${scenario.risk}`);
    }
    return 0;
  }

  const agyBinary = resolveAgyBinary();
  const baseDir = mkdtempSync(join(tmpdir(), "zookeeper-antigravity-e2e-"));
  const env = isolatedEnv(join(baseDir, "home"));
  const selected = SCENARIOS.filter((scenario) =>
    options.scenarios.includes(scenario.id),
  );
  const reports: ScenarioReport[] = [];
  const startedAt = Date.now();
  let exitCode = 1;

  try {
    for (const [index, scenario] of selected.entries()) {
      process.stdout.write(
        `[${index + 1}/${selected.length}] ${scenario.id} — ${scenario.title}`,
      );
      const scenarioStarted = Date.now();
      const workDir = join(baseDir, "scenarios", scenario.id);
      mkdirSync(workDir, { recursive: true });
      const checks = new CheckSink(scenario.id);
      let errorMessage: string | undefined;
      try {
        scenario.run({
          repoRoot: REPO_ROOT,
          agyBinary,
          workDir,
          env,
          checks,
        });
      } catch (err) {
        errorMessage = err instanceof Error ? err.message : String(err);
        checks.add({
          id: "scenario_exception",
          title: "场景执行未抛出未捕获异常",
          status: false,
          detail: errorMessage,
        });
      }

      const status =
        errorMessage === undefined && !checks.failed ? "pass" : "fail";
      const report: ScenarioReport = {
        id: scenario.id,
        title: scenario.title,
        risk: scenario.risk,
        durationMs: Date.now() - scenarioStarted,
        status,
        artifactsDir: workDir,
        checks: checks.checks,
        ...(errorMessage !== undefined ? { error: errorMessage } : {}),
      };
      reports.push(report);
      console.log(
        ` · ${status === "pass" ? "通过" : "失败"} (${formatDuration(report.durationMs)})`,
      );
    }
  } finally {
    const report = summarize({
      agyBinary,
      scenarios: reports,
      durationMs: Date.now() - startedAt,
    });
    console.log("");
    console.log(renderReport(report, { verbose: options.verbose }));
    const summaryPath = join(baseDir, "summary.json");
    writeFileSync(summaryPath, `${JSON.stringify(report, null, 2)}\n`);
    exitCode = suiteExitCode(report);
    const retain = shouldRetainArtifacts(report, options.keep);
    const notice = renderArtifactNotice({
      report,
      keep: options.keep,
      summaryPath,
      verbose: options.verbose,
    });
    if (notice !== "") console.log(`\n${notice}`);
    if (!retain) {
      rmSync(baseDir, { recursive: true, force: true });
    }
  }
  return exitCode;
}

try {
  const code = await main();
  process.exitCode = code;
} catch (error) {
  if (error instanceof HarnessError) {
    console.error(`Antigravity E2E 前置检查失败：${error.message}`);
    if (error.detail !== undefined) console.error(`  ${error.detail}`);
  } else {
    console.error("Antigravity E2E 套件异常：", error);
  }
  process.exitCode = 1;
}
