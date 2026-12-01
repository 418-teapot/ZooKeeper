import { expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ContextPruningConfig } from "../../../src/core/config-types.js";
import type { ContextRuntime } from "../../../src/core/context/runtime.js";
import { contentFingerprint } from "../../../src/core/context/spanhash.js";
import { type Mark, markKey } from "../../../src/core/context/state.js";
import { permitFor } from "../../../src/testkits/context-runtime.js";
import { compareSnapshots } from "../framework/compare.js";
import type {
  PipelineHost,
  RoundAction,
  RoundCapture,
  Scenario,
  ScenarioCapture,
  ScenarioRound,
} from "./types.js";

async function runAction<M>(
  action: RoundAction | undefined,
  sessionID: string,
  config: ContextPruningConfig,
  messages: M[],
  notifications: string[],
  host: PipelineHost<M>,
): Promise<{ result: string | null; error: string | null }> {
  if (!action) return { result: null, error: null };

  const stateOf = (runtime: ContextRuntime) => {
    const state = runtime.read(permitFor(sessionID), (draft) => draft);
    if (state === undefined)
      throw new Error(`no committed state: ${sessionID}`);
    return state;
  };
  const state = stateOf(host.runtime);

  try {
    switch (action.kind) {
      case "compress-tool":
      case "decompress-tool":
      case "compress-tool-raw":
      case "decompress-tool-raw":
        return await host.runTool(
          action,
          sessionID,
          config,
          messages,
          notifications,
        );
      case "add-mark": {
        const target = host.resolveMarkTarget(messages, action.callID);
        if (target === null) return { result: null, error: null };
        const key = markKey(target.ordinal, target.regionIndex);
        if (state.marks.has(key)) return { result: null, error: null };
        const now = Date.now();
        const mark: Mark = {
          anchorOrdinal: target.ordinal,
          regionIndex: target.regionIndex,
          content: target.text,
          contentHash: contentFingerprint(target.text),
          contentTokens: action.tokens,
          effective: action.effective,
          markedAt: now,
          ...(action.effective ? { effectiveAt: now, releasedAt: now } : {}),
        };
        state.marks.set(key, mark);
        return { result: null, error: null };
      }
      case "create-block": {
        host.landPlan(stateOf(host.runtime), messages, action.plan);
        return { result: null, error: null };
      }
      case "stale-block": {
        const block = stateOf(host.runtime).blocks.get(action.blockId);
        if (block) block.status = "stale";
        return { result: null, error: null };
      }
      case "restart": {
        host.restart();
        stateOf(host.runtime);
        return { result: null, error: null };
      }
      case "set-model-limit": {
        host.runtime.setModelLimit(
          permitFor(sessionID),
          action.context,
          "test-model",
        );
        return { result: null, error: null };
      }
      case "set-pending-view-change": {
        await host.runtime.commit(permitFor(sessionID), (draft) => {
          draft.pendingViewChange = true;
        });
        return { result: null, error: null };
      }
      default: {
        return { result: null, error: "unknown action kind" };
      }
    }
  } catch (err) {
    return {
      result: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runRound<M>(
  round: ScenarioRound<M>,
  sessionID: string,
  config: ContextPruningConfig,
  defaultHasCompressTool: boolean,
  host: PipelineHost<M>,
): Promise<RoundCapture> {
  const notifications: string[] = [];
  const merged: ContextPruningConfig = {
    ...config,
    ...(round.config ?? {}),
  };
  const messages = structuredClone(round.messages);
  const { result, error } = await runAction(
    round.action,
    sessionID,
    merged,
    messages,
    notifications,
    host,
  );

  if (round.runTransform !== false) {
    const hasCompressTool = round.hasCompressTool ?? defaultHasCompressTool;
    await host.runTransform(
      sessionID,
      messages,
      merged,
      hasCompressTool,
      (text) => notifications.push(text),
    );
  }

  return {
    label: round.label,
    view: host.captureView(messages),
    toolResult: result,
    toolError: error,
    notifications,
  };
}

export async function runScenario<M>(
  scenario: Scenario<M>,
  host: PipelineHost<M>,
): Promise<ScenarioCapture> {
  const rounds: RoundCapture[] = [];
  for (const round of scenario.rounds) {
    rounds.push(
      await runRound(
        round,
        scenario.sessionID,
        scenario.config,
        scenario.hasCompressTool ?? false,
        host,
      ),
    );
  }
  return { scenario: scenario.id, rounds };
}

export async function assertScenarioMatchesSnapshot<M>(
  scenario: Scenario<M>,
  host: PipelineHost<M>,
  snapshotDir: string,
  update: boolean,
): Promise<void> {
  const capture = await runScenario(scenario, host);

  if (update) {
    mkdirSync(snapshotDir, { recursive: true });
    writeFileSync(
      join(snapshotDir, `${capture.scenario}.json`),
      `${JSON.stringify(capture, null, 2)}\n`,
      "utf8",
    );
    return;
  }

  const path = join(snapshotDir, `${capture.scenario}.json`);
  expect(existsSync(path), `missing snapshot ${path}`).toBe(true);
  const expected = JSON.parse(readFileSync(path, "utf8")) as ScenarioCapture;
  const diffs = compareSnapshots(capture, expected);
  expect(
    diffs,
    `scenario ${scenario.id} diverged from baseline:\n${diffs.join("\n")}`,
  ).toEqual([]);
}
