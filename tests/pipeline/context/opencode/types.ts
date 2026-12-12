import type { OpenCodeMessage } from "../../../../src/adapters/opencode/types.js";
import type {
  Scenario as SharedScenario,
  ScenarioRound as SharedScenarioRound,
} from "../types.js";

export type Scenario = SharedScenario<OpenCodeMessage>;
export type ScenarioRound = SharedScenarioRound<OpenCodeMessage>;

export type {
  CompressionPlan,
  PipelineHost,
  RoundAction,
  RoundCapture,
  ScenarioCapture,
  ToolRoundAction,
  ViewMessageCapture,
  ViewToolPartCapture,
} from "../types.js";
