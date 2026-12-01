function extractAnsiCode(
  str: string,
  pos: number,
): { code: string; length: number } | null {
  if (pos >= str.length || str[pos] !== "\x1b") return null;
  const next = str[pos + 1];

  if (next === "[") {
    let j = pos + 2;
    while (j < str.length && !/[mGKHJ]/.test(str[j])) j++;
    if (j < str.length) {
      return { code: str.substring(pos, j + 1), length: j + 1 - pos };
    }
    return null;
  }

  if (next === "]" || next === "_") {
    let j = pos + 2;
    while (j < str.length) {
      if (str[j] === "\x07") {
        return { code: str.substring(pos, j + 1), length: j + 1 - pos };
      }
      if (str[j] === "\x1b" && str[j + 1] === "\\") {
        return { code: str.substring(pos, j + 2), length: j + 2 - pos };
      }
      j++;
    }
    return null;
  }

  return null;
}

/** Drops ANSI CSI, OSC and APC codes; text without ESC returns unchanged. */
export function stripTerminalSequences(text: string): string {
  if (!text.includes("\x1b")) return text;
  let result = "";
  let i = 0;
  while (i < text.length) {
    const ansi = extractAnsiCode(text, i);
    if (ansi) {
      i += ansi.length;
      continue;
    }
    result += text[i];
    i++;
  }
  return result;
}
