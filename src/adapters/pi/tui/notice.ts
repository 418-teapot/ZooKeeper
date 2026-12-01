/**
 * Renders a `[zoo]` notice entry; blank content renders no component.
 */
export function buildPiNoticeEntryRenderer(): (
  entry: unknown,
  _options: unknown,
  theme: unknown,
) => unknown {
  return (entry, _options, theme) => {
    const data = (entry as { data?: { content?: unknown } } | undefined)?.data;
    const content = typeof data?.content === "string" ? data.content : "";
    if (!content.trim()) return undefined;
    const t = theme as
      | { fg?: (color: string, text: string) => string }
      | undefined;
    const label = t?.fg ? t.fg("customMessageLabel", "[zoo]") : "[zoo]";
    const text = `${label}\n${content}`;
    return {
      render(): string[] {
        return text.split("\n");
      },
      invalidate(): void {},
    };
  };
}
