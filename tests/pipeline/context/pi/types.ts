import type { PiAgentMessage } from "../../../../src/adapters/pi/types.js";
import type {
  Scenario as SharedScenario,
  ScenarioRound as SharedScenarioRound,
} from "../types.js";

export type Scenario = SharedScenario<PiAgentMessage>;
export type ScenarioRound = SharedScenarioRound<PiAgentMessage>;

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
