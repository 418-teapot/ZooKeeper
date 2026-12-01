import type {
  ToolArgDefinition,
  ToolDefinitionContribution,
  ToolDefinitionView,
} from "./unit.js";

/** Copies a tool definition into a mutable view; non-object args drop. */
export function createToolDefinitionView(
  name: string,
  description: string | undefined,
  args: Record<string, unknown> | undefined,
): ToolDefinitionView {
  const viewArgs: Record<string, ToolArgDefinition> = {};
  for (const [key, schema] of Object.entries(args ?? {})) {
    if (schema !== null && typeof schema === "object") {
      viewArgs[key] = structuredClone(schema as Record<string, unknown>);
    }
  }
  return { name, description, args: viewArgs };
}

/** Runs each contribution in order; every one edits the shared view. */
export async function runToolDefinitionContributions(
  view: ToolDefinitionView,
  contributions: readonly ToolDefinitionContribution[],
): Promise<void> {
  for (const contribution of contributions) {
    await contribution.handle(view);
  }
}

/** Edits found after the hooks ran; absent keys mean nothing changed. */
export interface ToolDefinitionChanges {
  description?: string;
  args: Record<string, string | undefined>;
}

/** Compares a view with the original definition and lists the edits. */
export function collectToolDefinitionChanges(
  view: ToolDefinitionView,
  originalDescription: string | undefined,
  originalArgs: Record<string, unknown> | undefined,
): ToolDefinitionChanges {
  const changes: ToolDefinitionChanges = { args: {} };
  if (
    view.description !== undefined &&
    view.description !== originalDescription
  ) {
    changes.description = view.description;
  }
  for (const [name, schema] of Object.entries(originalArgs ?? {})) {
    if (schema === null || typeof schema !== "object") continue;
    const argView = view.args?.[name];
    if (argView === undefined) continue;
    if (
      argView.description !== (schema as { description?: unknown }).description
    ) {
      changes.args[name] = argView.description;
    }
  }
  return changes;
}
