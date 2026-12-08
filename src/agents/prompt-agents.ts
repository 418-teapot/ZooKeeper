import { type AgentUnitDescriptor, definePromptAgent } from "../core/unit.js";
import { BEAVER_DESCRIPTION, BEAVER_PROMPT } from "./beaver.js";
import { EAGLE_DESCRIPTION, EAGLE_PROMPT } from "./eagle.js";
import { KIWI_DESCRIPTION, KIWI_PROMPT } from "./kiwi.js";
import { LYNX_DESCRIPTION, LYNX_PROMPT } from "./lynx.js";
import { SPIDER_DESCRIPTION, SPIDER_PROMPT } from "./spider.js";

const PROMPT_AGENTS: readonly (readonly [string, string, string])[] = [
  ["beaver", BEAVER_PROMPT, BEAVER_DESCRIPTION],
  ["lynx", LYNX_PROMPT, LYNX_DESCRIPTION],
  ["spider", SPIDER_PROMPT, SPIDER_DESCRIPTION],
  ["eagle", EAGLE_PROMPT, EAGLE_DESCRIPTION],
  ["kiwi", KIWI_PROMPT, KIWI_DESCRIPTION],
];

/** Units of the fixed-prompt agents: beaver, lynx, spider, eagle, kiwi. */
export const promptAgentUnits: AgentUnitDescriptor[] = PROMPT_AGENTS.map(
  ([name, prompt, description]) => definePromptAgent(name, prompt, description),
);
