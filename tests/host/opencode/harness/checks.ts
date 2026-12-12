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

  info(id: string, title: string, detail: string): CheckResult {
    return this.add({ id, title, status: "info", detail });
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
  host: { sdk: string };
  scenarios: ScenarioReport[];
  totals: { pass: number; fail: number; info: number };
  durationMs: number;
}

/** Aggregates per-scenario results into a suite summary. */
export function summarize(input: {
  sdk: string;
  scenarios: ScenarioReport[];
  durationMs: number;
}): SuiteReport {
  const checks = input.scenarios.flatMap((scenario) => scenario.checks);
  return {
    host: { sdk: input.sdk },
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
  const lines: string[] = [`宿主 SDK：${report.host.sdk}`, ""];
  report.scenarios.forEach((scenario, index) => {
    const status = scenario.status === "pass" ? "通过" : "失败";
    lines.push(
      `[${index + 1}/${report.scenarios.length}] ${scenario.id} — ${scenario.title} · ${status} (${formatDuration(scenario.durationMs)})`,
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
