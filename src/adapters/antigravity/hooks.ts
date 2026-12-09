import { fileURLToPath } from "node:url";
import type { ValidationLimits } from "../../core/validate.js";
import { PLUGIN_NAME } from "./manifest.js";
import type {
  BundleDelta,
  CleanSpec,
  CompileContext,
  PluginComponent,
} from "./types.js";

const HOOKS_CONFIG_FILE = "hooks.json";
const HOOKS_DIR = "hooks";
const HOOK_SCRIPT_REL = `${HOOKS_DIR}/zoo-hook.js`;
const HOOK_CLI_ENTRY = fileURLToPath(new URL("./hook-cli.ts", import.meta.url));

interface BunBuildOutput {
  readonly success: boolean;
  readonly outputs: readonly { text(): Promise<string> }[];
  readonly logs: readonly { message?: string }[];
}

interface BunGlobal {
  build(options: {
    entrypoints: string[];
    target?: "bun" | "browser" | "node";
    format?: "esm" | "cjs" | "iife";
    minify?: boolean;
    define?: Record<string, string>;
  }): Promise<BunBuildOutput>;
}

function getBunBuilder(): BunGlobal["build"] {
  const bun = (globalThis as { Bun?: Partial<BunGlobal> }).Bun;
  if (typeof bun?.build !== "function") {
    throw new Error("Bun.build is required to bundle Antigravity hooks");
  }
  return bun.build.bind(bun);
}

/** Renders Antigravity's top-level hooks.json for PreToolUse gating. */
export function renderHooksConfig(): string {
  const config = {
    [PLUGIN_NAME]: {
      enabled: true,
      PreToolUse: [
        {
          matcher: "^invoke_subagent$",
          hooks: [
            {
              type: "command",
              command: `bun ./${HOOK_SCRIPT_REL}`,
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

async function bundleHookCli(limits: ValidationLimits): Promise<string> {
  const build = getBunBuilder();
  const result = await build({
    entrypoints: [HOOK_CLI_ENTRY],
    target: "bun",
    format: "esm",
    minify: false,
    define: {
      __ZOO_LIMITS__: JSON.stringify(limits),
    },
  });

  if (!result.success || result.outputs.length === 0) {
    const details = result.logs
      .map((entry) => entry.message)
      .filter((msg): msg is string => Boolean(msg))
      .join("; ");
    throw new Error(
      `Failed to bundle Antigravity hook CLI${details ? `: ${details}` : ""}`,
    );
  }

  return result.outputs[0].text();
}

export const hooksComponent: PluginComponent = {
  name: "hooks",
  categories: ["hooks"],
  async compile(ctx: CompileContext): Promise<BundleDelta> {
    const cleans: readonly CleanSpec[] = [
      { dir: ".", suffix: HOOKS_CONFIG_FILE, backup: true },
      { dir: HOOKS_DIR, suffix: null, backup: true },
    ];

    const hasSubagentPrompt =
      ctx.selection.report.selected.includes("subagent-prompt");
    if (!hasSubagentPrompt) {
      return { cleans };
    }

    const bundledScript = await bundleHookCli(ctx.limits);
    return {
      writes: {
        [HOOKS_CONFIG_FILE]: renderHooksConfig(),
        [HOOK_SCRIPT_REL]: bundledScript,
      },
      cleans,
      summary: [{ singular: "hook", count: 1 }],
    };
  },
};
