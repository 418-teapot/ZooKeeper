import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CheckSink,
  formatDuration,
  renderArtifactNotice,
  renderReport,
  type ScenarioReport,
  shouldRetainArtifacts,
  suiteExitCode,
  summarize,
} from "./harness/checks.js";
import { parseArgs, renderUsage } from "./harness/cli.js";
import {
  initIsolatedEnv,
  writeOpenCodeConfig,
  writeRuntimeConfig,
} from "./harness/env.js";
import { startMockLlmServer } from "./harness/mock-llm.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

async function main(): Promise<number> {
  const baseDir = mkdtempSync(join(tmpdir(), "zookeeper-opencode-e2e-"));
  let mockLlm: Awaited<ReturnType<typeof startMockLlmServer>> | undefined;
  let retain = false;

  try {
    const paths = initIsolatedEnv(baseDir);

    // Import OpenCode SDK and ZooKeeper runtime modules only after HOME/XDG env
    // isolation is active so module-level path caching targets `baseDir`.
    const [{ SCENARIOS }, { resetForTesting }, { withTimeout }] =
      await Promise.all([
        import("./scenarios/index.js"),
        import("./harness/reset.js"),
        import("./harness/runtime.js"),
      ]);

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
        console.log(
          `${scenario.id}\t${scenario.title}\t风险：${scenario.risk}`,
        );
      }
      return 0;
    }

    mockLlm = await startMockLlmServer();
    writeOpenCodeConfig(paths.opencodeConfigDir, REPO_ROOT, mockLlm.baseUrl);

    const selected = SCENARIOS.filter((scenario) =>
      options.scenarios.includes(scenario.id),
    );
    const reports: ScenarioReport[] = [];
    const startedAt = Date.now();

    for (const [index, scenario] of selected.entries()) {
      process.stdout.write(
        `[${index + 1}/${selected.length}] ${scenario.id} — ${scenario.title}`,
      );
      const scenarioStarted = Date.now();
      const directory = join(baseDir, "scenarios", scenario.id, "workspace");
      mkdirSync(directory, { recursive: true });
      writeRuntimeConfig(
        paths.runtimeFilePath,
        REPO_ROOT,
        scenario.runtimeOverrides,
      );
      mockLlm.reset();
      resetForTesting();

      const checks = new CheckSink(scenario.id);
      let errorMessage: string | undefined;
      try {
        await withTimeout(
          scenario.run({
            repoRoot: REPO_ROOT,
            paths,
            directory,
            mockLlm,
            checks,
          }),
          25_000,
          `scenario ${scenario.id}`,
        );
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
        artifactsDir: directory,
        checks: checks.checks,
        ...(errorMessage !== undefined ? { error: errorMessage } : {}),
      };
      reports.push(report);
      console.log(
        ` · ${status === "pass" ? "通过" : "失败"} (${formatDuration(report.durationMs)})`,
      );
    }

    const report = summarize({
      sdk: "@opencode/sdk@2.5.1",
      scenarios: reports,
      durationMs: Date.now() - startedAt,
    });
    console.log("");
    console.log(renderReport(report, { verbose: options.verbose }));
    const summaryPath = join(baseDir, "summary.json");
    writeFileSync(summaryPath, `${JSON.stringify(report, null, 2)}\n`);
    const exitCode = suiteExitCode(report);
    retain = shouldRetainArtifacts(report, options.keep);
    const notice = renderArtifactNotice({
      report,
      keep: options.keep,
      summaryPath,
      verbose: options.verbose,
    });
    if (notice !== "") console.log(`\n${notice}`);
    return exitCode;
  } finally {
    await mockLlm?.close();
    if (!retain) {
      rmSync(baseDir, { recursive: true, force: true });
    }
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error("OpenCode E2E 套件异常：", error);
  process.exitCode = 1;
}
