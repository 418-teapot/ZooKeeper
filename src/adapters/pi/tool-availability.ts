import { ASK_TOOL_NAME } from "../../core/ask.js";

const CANONICAL_TO_PI_TOOL: Readonly<Record<string, string>> = {
  shell: "bash",
};

/** Translates canonical denied verbs into pi tool names. */
export function mapDeniedToolsToPi(denied: readonly string[]): string[] {
  return denied.map((verb) => CANONICAL_TO_PI_TOOL[verb] ?? verb);
}

/** New tool list; ask stays only when it is registered, available, allowed. */
export function withAskVisibility(
  tools: readonly string[],
  facts: { registered: boolean; available: boolean; denied: boolean },
): string[] {
  const visible = facts.registered && facts.available && !facts.denied;
  if (!visible) return tools.filter((tool) => tool !== ASK_TOOL_NAME);
  return tools.includes(ASK_TOOL_NAME) ? [...tools] : [...tools, ASK_TOOL_NAME];
}
