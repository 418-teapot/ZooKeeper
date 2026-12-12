import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentEditor } from "@opencode/plugin/promise/agent";
import type { CommandEditor } from "@opencode/plugin/promise/command";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { SkillEditor } from "@opencode/plugin/promise/skill";
import type { ToolEditor } from "@opencode/plugin/promise/tool";
import * as Tool from "@opencode/plugin/promise/tool";
import type { Skill } from "@opencode/schema/skill";
import { type JsonSchema, Schema } from "effect";
import type { ComposedResult } from "../../core/compose.js";
import type { AgentModeMap } from "../../core/config-types.js";
import { isRecord } from "../../core/records.js";
import type { Selection } from "../../core/selection.js";
import {
  collectToolDefinitionChanges,
  createToolDefinitionView,
} from "../../core/tool-definition.js";
import type {
  ToolContribution,
  ToolDefinitionContribution,
} from "../../core/unit.js";
import { log } from "../../utils/logger.js";
import type { SessionWorkRunner } from "./lifecycle-wiring.js";

/** Domain transform endpoints exposed by the OpenCode V2 plugin context. */
export interface OpenCodeTransformContext {
  readonly agent: {
    readonly transform: (
      callback: (editor: AgentEditor) => void,
    ) => Promise<Registration>;
  };
  readonly skill: {
    readonly transform: (
      callback: (editor: SkillEditor) => void,
    ) => Promise<Registration>;
  };
  readonly tool: {
    readonly transform: (
      callback: (editor: ToolEditor) => void,
    ) => Promise<Registration>;
  };
  readonly command: {
    readonly transform: (
      callback: (editor: CommandEditor) => void,
    ) => Promise<Registration>;
  };
}

/** Composed contributions and host adapters wired into domain transforms. */
export interface OpenCodeTransformDeps {
  readonly composed: ComposedResult;
  readonly selection: Selection;
  readonly agentModes: AgentModeMap;
  readonly runSession: SessionWorkRunner;
  readonly skillsDir: string;
}

/** Converts a ZooKeeper tool definition's args into standard JSON Schema. */
export function toToolJsonSchema(
  tool: Pick<ToolContribution, "args" | "required">,
): JsonSchema.JsonSchema {
  return {
    type: "object",
    properties: (tool.args ?? {}) as Record<string, JsonSchema.JsonSchema>,
    ...(tool.required !== undefined ? { required: tool.required } : {}),
    additionalProperties: false,
  };
}

function stripQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/** Parses YAML frontmatter (`name`, `description`) and body from `SKILL.md`. */
export function parseSkillMarkdown(raw: string): {
  name?: string;
  description?: string;
  content: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) {
    return { content: raw };
  }
  const frontmatter = match[1] ?? "";
  const body = (match[2] ?? "").replace(/^(?:\r?\n)+/, "");
  let name: string | undefined;
  let description: string | undefined;

  for (const line of frontmatter.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = stripQuotes(line.slice(colon + 1).trim());
    if (key === "name" && value.length > 0) {
      name = value;
    } else if (key === "description" && value.length > 0) {
      description = value;
    }
  }

  return {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    content: body,
  };
}

function loadSkillInfo(
  skillsDir: string,
  skillName: string,
): Skill.Info | undefined {
  const filePath = resolve(skillsDir, skillName, "SKILL.md");
  if (!existsSync(filePath)) {
    log.warn({
      hook: "plugin",
      event: "skill_file_missing",
      skill: skillName,
      path: filePath,
    });
    return undefined;
  }

  try {
    const raw = readFileSync(filePath, "utf-8");
    const parsed = parseSkillMarkdown(raw);
    return {
      id: skillName as Skill.ID,
      name: (parsed.name ?? skillName) as Skill.Name,
      ...(parsed.description !== undefined
        ? { description: parsed.description }
        : {}),
      path: filePath as Skill.Info["path"],
      content: parsed.content,
    };
  } catch (err) {
    log.warn({
      hook: "plugin",
      event: "skill_read_error",
      skill: skillName,
      error: String(err),
    });
    return undefined;
  }
}

function extractToolProperties(
  input: unknown,
): Record<string, unknown> | undefined {
  if (Schema.isSchema(input)) {
    const doc = Schema.toJsonSchemaDocument(input as Schema.Top);
    const props = (doc.schema as { properties?: unknown })?.properties;
    return isRecord(props) ? props : undefined;
  }
  if (isRecord(input) && isRecord(input.properties)) {
    return input.properties;
  }
  return undefined;
}

function applyArgDescriptions(
  input: unknown,
  changes: Record<string, string | undefined>,
): unknown {
  const entries = Object.entries(changes);
  if (entries.length === 0) return input;

  if (
    Schema.isSchema(input) &&
    "fields" in input &&
    isRecord((input as { fields?: unknown }).fields)
  ) {
    const fields = {
      ...(input as { fields: Record<string, unknown> }).fields,
    };
    let changed = false;
    for (const [key, description] of entries) {
      const field = fields[key] as
        | { annotate?: (meta: { description?: string }) => unknown }
        | undefined;
      if (field && typeof field.annotate === "function") {
        fields[key] = field.annotate({ description });
        changed = true;
      }
    }
    return changed
      ? Schema.Struct(fields as Record<string, Schema.Top>)
      : input;
  }

  if (isRecord(input) && isRecord(input.properties)) {
    const properties = { ...input.properties };
    let changed = false;
    for (const [key, description] of entries) {
      const prop = properties[key];
      if (isRecord(prop)) {
        properties[key] = { ...prop, description };
        changed = true;
      }
    }
    return changed ? { ...input, properties } : input;
  }

  return input;
}

function applyToolDefinitionsToEditor(
  editor: ToolEditor,
  contributions: readonly ToolDefinitionContribution[],
): void {
  editor.update("subagent", (tool) => {
    const properties = extractToolProperties(tool.input);
    const view = createToolDefinitionView(
      "subagent",
      tool.description,
      properties,
    );
    for (const contribution of contributions) {
      void contribution.handle(view);
    }
    const changes = collectToolDefinitionChanges(
      view,
      tool.description,
      properties,
    );
    if (changes.description !== undefined) {
      tool.description = changes.description;
    }
    tool.input = applyArgDescriptions(
      tool.input,
      changes.args,
    ) as typeof tool.input;
  });
}

function registerAgentTransform(
  ctx: OpenCodeTransformContext,
  deps: OpenCodeTransformDeps,
): Promise<Registration> {
  const { composed, selection, agentModes } = deps;
  const defaultPrimary = selection.orchestrator ?? selection.primaries[0];

  return ctx.agent.transform((editor) => {
    for (const agent of composed.agents) {
      editor.update(agent.name, (draft) => {
        draft.system = agent.prompt;
        if (agent.description !== undefined && agent.description.length > 0) {
          draft.description = agent.description;
        }
        const mode = agentModes[agent.name];
        if (mode !== undefined) {
          draft.mode = mode;
        }
        log.debug({
          hook: "plugin",
          event: "agent_loaded",
          agent: agent.name,
          prompt_len: agent.prompt.length,
        });
      });
    }
    if (defaultPrimary !== undefined) {
      editor.default(defaultPrimary);
    }
  });
}

function registerSkillTransform(
  ctx: OpenCodeTransformContext,
  deps: OpenCodeTransformDeps,
): Promise<Registration> {
  const { composed, skillsDir } = deps;

  return ctx.skill.transform((editor) => {
    for (const skill of composed.skills) {
      const info = loadSkillInfo(skillsDir, skill.name);
      if (info === undefined) continue;
      if (editor.get(info.id) === undefined) {
        editor.add(info);
      } else {
        editor.update(info.id, (draft) => {
          draft.name = info.name;
          if (info.description !== undefined) {
            draft.description = info.description;
          }
          draft.path = info.path;
          draft.content = info.content;
        });
      }
      log.debug({
        hook: "plugin",
        event: "skill_registered",
        skill: skill.name,
      });
    }
  });
}

function registerToolTransform(
  ctx: OpenCodeTransformContext,
  deps: OpenCodeTransformDeps,
): Promise<Registration> {
  const { composed, runSession } = deps;

  return ctx.tool.transform((editor) => {
    for (const toolDef of Object.values(composed.tools)) {
      editor.add({
        name: toolDef.name,
        description: toolDef.description,
        options: { codemode: false },
        input: toToolJsonSchema(toolDef),
        execute: async (input, toolCtx) => {
          // Reading toolCtx.signal once opts into cooperative stop on user cancel.
          const rawSignal = toolCtx.signal;
          const caller =
            rawSignal instanceof AbortSignal ? rawSignal : undefined;
          const result = await runSession.runSession(
            toolCtx.sessionID,
            (permit) =>
              toolDef.execute(input, {
                sessionID: permit.sessionID,
                callID: toolCtx.id,
                signal: permit.signal,
                permit,
              }),
            caller,
          );
          if (result === undefined) {
            throw new Tool.Error({
              message: "Tool execution aborted or session stopped",
            });
          }
          return {
            content: result.text,
            ...(isRecord(result.data) ? { metadata: result.data } : {}),
          };
        },
      });
    }

    if (composed.toolDefinition.length > 0) {
      applyToolDefinitionsToEditor(editor, composed.toolDefinition);
    }
  });
}

function registerCommandTransform(
  ctx: OpenCodeTransformContext,
  deps: OpenCodeTransformDeps,
): Promise<Registration> {
  const { composed, runSession } = deps;

  return ctx.command.transform((editor) => {
    for (const command of Object.values(composed.commands)) {
      editor.add({
        name: command.name,
        description: command.description,
        execute: async ({ sessionID, prompt }) => {
          await runSession.runSession(sessionID, (permit) =>
            command.handle(
              {
                command: command.name,
                sessionID,
                arguments: prompt.text ?? "",
              },
              permit,
            ),
          );
        },
      });
    }
  });
}

/** Registers OpenCode V2 domain transforms and returns their registrations. */
export async function registerTransforms(
  ctx: OpenCodeTransformContext,
  deps: OpenCodeTransformDeps,
): Promise<Registration[]> {
  const registrations: Registration[] = [];
  const { composed, selection } = deps;
  if (selection.status !== "ready") {
    return registrations;
  }

  if (
    composed.agents.length > 0 ||
    selection.orchestrator !== undefined ||
    selection.primaries.length > 0
  ) {
    registrations.push(await registerAgentTransform(ctx, deps));
  }
  if (composed.skills.length > 0) {
    registrations.push(await registerSkillTransform(ctx, deps));
  }
  if (
    Object.keys(composed.tools).length > 0 ||
    composed.toolDefinition.length > 0
  ) {
    registrations.push(await registerToolTransform(ctx, deps));
  }
  if (Object.keys(composed.commands).length > 0) {
    registrations.push(await registerCommandTransform(ctx, deps));
  }

  return registrations;
}
