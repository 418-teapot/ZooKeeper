import { truncateToWidth } from "@earendil-works/pi-tui";

/**
 * Renders a `[zoo]` view entry; every line clips to the given width.
 */
export function buildPiViewEntryRenderer(): (
  entry: unknown,
  _options: unknown,
  theme: unknown,
) => unknown {
  return (entry, _options, theme) => {
    const data = (entry as { data?: { lines?: unknown } } | undefined)?.data;
    const lines = Array.isArray(data?.lines)
      ? data.lines.filter((line): line is string => typeof line === "string")
      : [];
    if (lines.length === 0) return undefined;
    const t = theme as
      | { fg?: (color: string, text: string) => string }
      | undefined;
    const label = t?.fg ? t.fg("customMessageLabel", "[zoo]") : "[zoo]";
    return {
      render(width: number): string[] {
        return [
          truncateToWidth(label, width),
          ...lines.map((line) => truncateToWidth(line, width)),
        ];
      },
      invalidate(): void {},
    };
  };
}
