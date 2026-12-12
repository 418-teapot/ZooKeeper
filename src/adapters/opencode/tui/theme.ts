import type { ColorInput, RGBA } from "@opentui/core";
import type { DisplayHue } from "../../../core/display.js";
import { isRecord } from "../../../core/records.js";

/** OpenTUI color palette resolved from OpenCode's TUI theme with safe fallbacks. */
export interface TuiTheme {
  readonly primary: ColorInput;
  readonly text: ColorInput;
  readonly textMuted: ColorInput;
  readonly backgroundElement: ColorInput;
  readonly borderSubtle: ColorInput;
  readonly success: ColorInput;
  readonly warning: ColorInput;
  readonly error: ColorInput;
}

/** Fallback hex colors used when a host theme entry is missing. */
export const FALLBACK_THEME: TuiTheme = {
  primary: "#89b4fa",
  text: "#cdd6f4",
  textMuted: "#6c7086",
  backgroundElement: "#313244",
  borderSubtle: "#45475a",
  success: "#a6e3a1",
  warning: "#f9e2af",
  error: "#f38ba8",
};

function isRgbaLike(value: unknown): value is RGBA {
  return (
    typeof value === "object" &&
    value !== null &&
    "buffer" in value &&
    typeof (value as { toInts?: unknown }).toInts === "function"
  );
}

function pickColor(
  source: Record<string, unknown> | undefined,
  key: keyof TuiTheme,
): ColorInput {
  const value = source?.[key];
  if (typeof value === "string" && value.trim().length > 0) {
    return value;
  }
  if (isRgbaLike(value)) {
    return value;
  }
  return FALLBACK_THEME[key];
}

/** Safely extracts OpenTUI colors from `context.theme` without `@opencode/theme`. */
export function resolveTuiTheme(rawTheme: unknown): TuiTheme {
  const root = isRecord(rawTheme) ? rawTheme : undefined;
  const source = root && isRecord(root.current) ? root.current : root;
  return {
    primary: pickColor(source, "primary"),
    text: pickColor(source, "text"),
    textMuted: pickColor(source, "textMuted"),
    backgroundElement: pickColor(source, "backgroundElement"),
    borderSubtle: pickColor(source, "borderSubtle"),
    success: pickColor(source, "success"),
    warning: pickColor(source, "warning"),
    error: pickColor(source, "error"),
  };
}

/** Maps a semantic `DisplayHue` to the resolved OpenTUI theme color. */
export function hueToThemeColor(theme: TuiTheme, hue: DisplayHue): ColorInput {
  switch (hue) {
    case "running":
      return theme.warning;
    case "success":
      return theme.success;
    case "error":
      return theme.error;
    case "muted":
      return theme.textMuted;
    case "accent":
      return theme.primary;
  }
}
