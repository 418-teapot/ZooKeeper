import { applyNudge } from "./nudge.js";
import { JSON_ERROR_REMINDER, JSON_ERROR_REMINDER_MARKER } from "./prompts.js";

/** Tools whose output never carries a JSON parse error. */
export const JSON_ERROR_TOOL_EXCLUDE_LIST = [
  "bash",
  "read",
  "glob",
  "grep",
  "fetch",
  "webfetch",
  "websearch",
  "subagent",
  "skill",
];

/** Lowercase lookup of `JSON_ERROR_TOOL_EXCLUDE_LIST`. */
export const JSON_ERROR_TOOL_EXCLUDES: Set<string> = new Set(
  JSON_ERROR_TOOL_EXCLUDE_LIST.map((n) => n.toLowerCase()),
);

/** Case-insensitive patterns that mark a JSON parse error. */
export const JSON_ERROR_PATTERNS: RegExp[] = [
  /json parse error/i,
  /failed to parse json/i,
  /invalid json/i,
  /malformed json/i,
  /unexpected end of json input/i,
  /syntaxerror:\s*unexpected token.*json/i,
  /json[^\n]*expected '\}'/i,
  /json[^\n]*unexpected eof/i,
];

/** Appends the reminder once, when the tool output matches an error pattern. */
export function recoverJsonError(
  input: { tool: string; sessionID?: string; callID?: string },
  output: { output?: string },
): void {
  let matchedPattern: RegExp | undefined;

  applyNudge({
    hook: "json-error-nudge",
    sessionID: input.sessionID ?? "",
    callID: input.callID,
    tool: input.tool,
    output,
    gateSkip: {
      event: "recovery_skipped",
      fields: { tool: input.tool, reason: "excluded" },
    },
    rules: [
      {
        matches: (tool) => !JSON_ERROR_TOOL_EXCLUDES.has(tool),
        guards: [
          () =>
            output.output == null
              ? {
                  event: "recovery_skipped",
                  fields: { tool: input.tool, reason: "no_output" },
                }
              : null,
          () =>
            (output.output as string).includes(JSON_ERROR_REMINDER_MARKER)
              ? {
                  event: "recovery_skipped",
                  fields: { tool: input.tool, reason: "already_marked" },
                }
              : null,
          () => {
            matchedPattern = JSON_ERROR_PATTERNS.find((pattern) =>
              pattern.test(output.output as string),
            );
            return matchedPattern
              ? null
              : {
                  event: "recovery_skipped",
                  fields: { tool: input.tool, reason: "no_match" },
                };
          },
        ],
        text: () => JSON_ERROR_REMINDER,
        event: "recovery_injected",
        fields: () => ({ tool: input.tool, pattern: matchedPattern?.source }),
      },
    ],
  });
}
