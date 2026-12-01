import type { MarkdownTheme } from "@earendil-works/pi-tui";
import type { DisplayHue } from "../../../core/display.js";

/** Color and style primitives that markdown tokens map to. */
export interface MarkdownThemeSource {
  fg(color: string, text: string): string;
  bold(text: string): string;
  italic(text: string): string;
  underline(text: string): string;
  strikethrough(text: string): string;
}

/** Maps every markdown token to one theme color or text style. */
export function fullMarkdownTheme(theme: MarkdownThemeSource): MarkdownTheme {
  return {
    heading: (text) => theme.fg("mdHeading", text),
    link: (text) => theme.fg("mdLink", text),
    linkUrl: (text) => theme.fg("mdLinkUrl", text),
    code: (text) => theme.fg("mdCode", text),
    codeBlock: (text) => theme.fg("mdCodeBlock", text),
    codeBlockBorder: (text) => theme.fg("mdCodeBlockBorder", text),
    quote: (text) => theme.fg("mdQuote", text),
    quoteBorder: (text) => theme.fg("mdQuoteBorder", text),
    hr: (text) => theme.fg("mdHr", text),
    listBullet: (text) => theme.fg("mdListBullet", text),
    bold: (text) => theme.bold(text),
    italic: (text) => theme.italic(text),
    underline: (text) => theme.underline(text),
    strikethrough: (text) => theme.strikethrough(text),
  };
}

/** Maps a display hue to the pi theme color that paints it. */
export function hueToPiColor(hue: DisplayHue): string {
  switch (hue) {
    case "running":
      return "warning";
    case "success":
      return "success";
    case "error":
      return "error";
    case "muted":
      return "dim";
    case "accent":
      return "accent";
  }
}
