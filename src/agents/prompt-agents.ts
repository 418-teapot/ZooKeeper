import { type AgentUnitDescriptor, definePromptAgent } from "../core/unit.js";
import { BEAVER_PROMPT } from "./beaver.js";
import { EAGLE_PROMPT } from "./eagle.js";
import { KIWI_PROMPT } from "./kiwi.js";
import { LYNX_PROMPT } from "./lynx.js";
import { SPIDER_PROMPT } from "./spider.js";

const PROMPT_AGENTS: readonly (readonly [string, string])[] = [
  ["beaver", BEAVER_PROMPT],
  ["lynx", LYNX_PROMPT],
  ["spider", SPIDER_PROMPT],
  ["eagle", EAGLE_PROMPT],
  ["kiwi", KIWI_PROMPT],
];

/** Units of the fixed-prompt agents: beaver, lynx, spider, eagle, kiwi. */
export const promptAgentUnits: AgentUnitDescriptor[] = PROMPT_AGENTS.map(
  ([name, prompt]) => definePromptAgent(name, prompt),
);
