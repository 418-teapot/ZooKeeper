export const PLUGIN_NAME = "zookeeper";
export const PLUGIN_SCHEMA = "https://antigravity.google/schemas/plugin.json";

export function renderPluginManifest(version: string | null): string {
  const manifest: Record<string, string> = {
    $schema: PLUGIN_SCHEMA,
    name: PLUGIN_NAME,
    description:
      "ZooKeeper multi-agent orchestration plugin exported from config.toml.",
  };
  if (typeof version === "string" && version.length > 0) {
    manifest.version = version;
  }
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
