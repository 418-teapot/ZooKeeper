export function toolPart(
  tool: string,
  input: unknown,
  output: unknown,
  status?: string,
  callID?: string,
): Record<string, unknown> {
  return {
    type: "tool",
    tool,
    ...(callID ? { callID } : {}),
    state: {
      input,
      output,
      ...(status ? { status } : {}),
    },
  };
}

export function textPart(
  text: string,
  ignored?: boolean,
): Record<string, unknown> {
  return { type: "text", text, ...(ignored ? { ignored: true } : {}) };
}
