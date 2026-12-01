import type { ContextMessageEntry } from "../../../../src/adapters/opencode/types.js";
import type {
  Scenario as SharedScenario,
  ScenarioRound as SharedScenarioRound,
} from "../types.js";

export type Scenario = SharedScenario<ContextMessageEntry>;
export type ScenarioRound = SharedScenarioRound<ContextMessageEntry>;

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
