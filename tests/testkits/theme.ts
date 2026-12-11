export interface StubTheme {
  fg(color: string, text: string): string;
  bg(color: string, text: string): string;
  bold(text: string): string;
  italic(text: string): string;
  underline(text: string): string;
  strikethrough(text: string): string;
}

export interface StubTui {
  requestRender(): void;
}

export function colorTag(color: string, text: string): string {
  return `<${color}>${text}</${color}>`;
}

function bracketTag(color: string, text: string): string {
  return `[${color}]${text}[/${color}]`;
}

function identity(text: string): string {
  return text;
}

export function makeTheme(overrides: Partial<StubTheme> = {}): StubTheme {
  return {
    fg: overrides.fg ?? colorTag,
    bg: overrides.bg ?? bracketTag,
    bold: overrides.bold ?? identity,
    italic: overrides.italic ?? identity,
    underline: overrides.underline ?? identity,
    strikethrough: overrides.strikethrough ?? identity,
  };
}

export function stubTui(): StubTui {
  return { requestRender() {} };
}
