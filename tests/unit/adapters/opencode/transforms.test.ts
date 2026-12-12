import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AgentEditor } from "@opencode/plugin/promise/agent";
import type {
  CommandDefinition,
  CommandEditor,
} from "@opencode/plugin/promise/command";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { SkillEditor } from "@opencode/plugin/promise/skill";
import type { ToolEditor } from "@opencode/plugin/promise/tool";
import * as Tool from "@opencode/plugin/promise/tool";
import { Schema } from "effect";
import {
  type OpenCodeTransformContext,
  parseSkillMarkdown,
  registerTransforms,
} from "../../../../src/adapters/opencode/transforms.js";
import { SUBAGENT_PROMPT_HINT } from "../../../../src/agents/parts.js";
import type { ComposedResult } from "../../../../src/core/compose.js";
import type { Selection } from "../../../../src/core/selection.js";
import type {
  ToolArgDefinition,
  ToolDefinitionView,
} from "../../../../src/core/unit.js";
import { enhanceSubagentDefinition } from "../../../../src/hooks/subagent-prompt/hook.js";
import {
  _getBufferForTesting,
  _resetForTesting,
  initLogger,
} from "../../../../src/utils/logger.js";
import { permitFor } from "../../../testkits/context-runtime.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

function emptyComposed(
  overrides: Partial<ComposedResult> = {},
): ComposedResult {
  return {
    agents: [],
    skills: [],
    afterExec: [],
    transform: [],
    textComplete: [],
    toolDefinition: [],
    onSettled: [],
    gate: null,
    gateNeedsCaller: false,
    tools: {},
    commands: {},
    report: {
      selected: [],
      skipped: [],
      unknown: [],
      invalid: null,
      unmaterialised: [],
      hostFact: null,
    },
    ...overrides,
  };
}

function readySelection(overrides: Partial<Selection> = {}): Selection {
  return {
    chosen: [],
    agents: ["dolphin", "lynx"],
    primaries: ["dolphin"],
    tools: [],
    orchestrator: "dolphin",
    status: "ready",
    report: {
      selected: [],
      skipped: [],
      unknown: [],
      invalid: null,
      unmaterialised: [],
      hostFact: null,
    },
    ...overrides,
  };
}

function createFakeTransformContext() {
  const agents = new Map<string, Record<string, any>>([
    [
      "dolphin",
      {
        id: "dolphin",
        name: "dolphin",
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        color: "#00AAFF",
        permissions: [{ action: "read", resource: "*", effect: "allow" }],
        mode: "primary",
        hidden: false,
        request: { settings: {}, headers: {}, body: {} },
      },
    ],
    [
      "lynx",
      {
        id: "lynx",
        name: "lynx",
        model: { providerID: "openai", id: "gpt-5" },
        color: "#FFAA00",
        permissions: [],
        mode: "subagent",
        hidden: false,
        request: { settings: {}, headers: {}, body: {} },
      },
    ],
  ]);
  let defaultAgent: string | undefined;

  const skills = new Map<string, Record<string, any>>();
  const tools = new Map<string, Record<string, any>>([
    [
      "subagent",
      {
        name: "subagent",
        description: "Spawn subagent",
        input: Schema.Struct({
          agent: Schema.String.annotate({ description: "Target agent" }),
          prompt: Schema.String.annotate({ description: "Original prompt" }),
        }),
        execute: async () => ({ content: "ok" }),
      },
    ],
  ]);
  const commands = new Map<string, CommandDefinition>();
  const disposed: string[] = [];

  const reg = (label: string): Promise<Registration> =>
    Promise.resolve({
      dispose: async () => {
        disposed.push(label);
      },
    });

  const ctx: OpenCodeTransformContext = {
    agent: {
      transform: (cb) => {
        const editor: AgentEditor = {
          list: () => [...agents.values()] as any,
          get: (id) => agents.get(id) as any,
          default: (id) => {
            defaultAgent = id;
          },
          update: (id, fn) => {
            const existing = agents.get(id);
            if (!existing) return;
            fn(existing as any);
          },
          remove: (id) => {
            agents.delete(id);
          },
        };
        cb(editor);
        return reg("agent");
      },
    },
    skill: {
      transform: (cb) => {
        const editor: SkillEditor = {
          list: () => [...skills.values()] as any,
          get: (id) => skills.get(id) as any,
          add: (skill) => {
            skills.set(skill.id, { ...skill });
          },
          update: (id, fn) => {
            const existing = skills.get(id);
            if (existing) fn(existing as any);
          },
          remove: (id) => {
            skills.delete(id);
          },
        };
        cb(editor);
        return reg("skill");
      },
    },
    tool: {
      transform: (cb) => {
        const editor: ToolEditor = {
          list: () => [...tools.values()] as any,
          get: (id) => tools.get(id) as any,
          namespace: () => {},
          add: (tool) => {
            tools.set(tool.name, { ...tool });
          },
          update: (id, fn) => {
            const existing = tools.get(id);
            if (existing) fn(existing as any);
          },
          remove: (id) => {
            tools.delete(id);
          },
        };
        cb(editor);
        return reg("tool");
      },
    },
    command: {
      transform: (cb) => {
        const editor: CommandEditor = {
          add: (def) => {
            commands.set(def.name, def);
          },
        };
        cb(editor);
        return reg("command");
      },
    },
  };

  return {
    ctx,
    agents,
    getDefaultAgent: () => defaultAgent,
    skills,
    tools,
    commands,
    disposed,
  };
}

let tmpDir: string;

beforeEach(() => {
  _resetForTesting();
  tmpDir = makeTmpDir("zoo-transforms-test");
  initLogger("opencode", { logDir: tmpDir });
});

afterEach(() => {
  _resetForTesting();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("registerTransforms", () => {
  it("injects agent system prompts and default primary while preserving opencode.json fields", async () => {
    const fake = createFakeTransformContext();
    await registerTransforms(fake.ctx, {
      composed: emptyComposed({
        agents: [
          { name: "dolphin", prompt: "DOLPHIN_SYSTEM", description: "Lead" },
          { name: "lynx", prompt: "LYNX_SYSTEM" },
        ],
      }),
      selection: readySelection(),
      agentModes: { dolphin: "primary", lynx: "subagent" },
      runSession: {
        runSession: async (id, work, signal) =>
          work(permitFor(id ?? "", signal)),
      },
      skillsDir: tmpDir,
    });

    const dolphin = fake.agents.get("dolphin");
    assert.ok(dolphin);
    assert.equal(dolphin.system, "DOLPHIN_SYSTEM");
    assert.equal(dolphin.description, "Lead");
    assert.deepEqual(dolphin.model, {
      providerID: "anthropic",
      id: "claude-sonnet-4-5",
    });
    assert.equal(dolphin.color, "#00AAFF");
    assert.equal(dolphin.permissions.length, 1);

    assert.equal(fake.agents.get("lynx")?.system, "LYNX_SYSTEM");
    assert.equal(fake.getDefaultAgent(), "dolphin");
  });

  it("loads SKILL.md frontmatter and body into SkillEditor", async () => {
    const skillDir = join(tmpDir, "compress-usage");
    mkdirSync(skillDir, { recursive: true });
    const skillPath = join(skillDir, "SKILL.md");
    writeFileSync(
      skillPath,
      [
        "---",
        "name: compress-usage",
        'description: "Compress tool guide"',
        "---",
        "",
        "# Body",
        "Use compress carefully.",
      ].join("\n"),
      "utf8",
    );

    const fake = createFakeTransformContext();
    await registerTransforms(fake.ctx, {
      composed: emptyComposed({
        skills: [{ name: "compress-usage" }],
      }),
      selection: readySelection(),
      agentModes: {},
      runSession: {
        runSession: async (id, work, signal) =>
          work(permitFor(id ?? "", signal)),
      },
      skillsDir: tmpDir,
    });

    const registered = fake.skills.get("compress-usage");
    assert.ok(registered);
    assert.equal(registered.id, "compress-usage");
    assert.equal(registered.name, "compress-usage");
    assert.equal(registered.description, "Compress tool guide");
    assert.equal(registered.path, skillPath);
    assert.equal(registered.content, "# Body\nUse compress carefully.");
  });

  it("registers composed tools with JSON Schema, WorkPermit, lazy signal, and updates subagent prompt schema", async () => {
    const fake = createFakeTransformContext();
    let seenCallID: string | undefined;
    let seenPermitActive = false;
    let signalReadCount = 0;

    await registerTransforms(fake.ctx, {
      composed: emptyComposed({
        tools: {
          compress: {
            name: "compress",
            description: "Compress messages",
            args: {
              ranges: {
                type: "array",
                items: { type: "object" },
              },
            },
            required: ["ranges"],
            execute: async (_args, call) => {
              seenCallID = call.callID;
              seenPermitActive = call.permit?.isActive() ?? false;
              return { text: "compressed", data: { count: 2 } };
            },
          },
        },
        toolDefinition: [
          {
            name: "enhanceSubagentDefinition",
            handle: enhanceSubagentDefinition,
          },
        ],
      }),
      selection: readySelection(),
      agentModes: {},
      runSession: {
        runSession: async (id, work, signal) =>
          work(permitFor(id ?? "", signal)),
      },
      skillsDir: tmpDir,
    });

    const compress = fake.tools.get("compress");
    assert.ok(compress);
    assert.deepEqual(compress.input, {
      type: "object",
      properties: {
        ranges: {
          type: "array",
          items: { type: "object" },
        },
      },
      required: ["ranges"],
      additionalProperties: false,
    });

    const ac = new AbortController();
    const result = await compress.execute(
      { ranges: [] },
      {
        sessionID: "ses-1",
        id: "call-42",
        agent: "dolphin",
        messageID: "msg-1",
        get signal() {
          signalReadCount += 1;
          return ac.signal;
        },
        progress: async () => {},
      },
    );
    assert.equal(seenCallID, "call-42");
    assert.equal(seenPermitActive, true);
    assert.equal(signalReadCount, 1);
    assert.deepEqual(result, {
      content: "compressed",
      metadata: { count: 2 },
    });

    const subagent = fake.tools.get("subagent");
    assert.ok(subagent);
    const jsonDoc = Schema.toJsonSchemaDocument(subagent.input);
    const promptDesc = (
      jsonDoc.schema as {
        properties?: Record<string, { description?: string }>;
      }
    ).properties?.prompt?.description;
    assert.ok(promptDesc?.includes("Original prompt"));
    assert.ok(promptDesc?.includes(SUBAGENT_PROMPT_HINT));
  });

  it("registers commands with WorkPermit and executes without COMMAND_HANDLED throw", async () => {
    const fake = createFakeTransformContext();
    const handled: Array<{
      command: string;
      sessionID: string;
      arguments: string;
      active: boolean;
    }> = [];

    await registerTransforms(fake.ctx, {
      composed: emptyComposed({
        commands: {
          debug: {
            name: "debug",
            description: "Start debug case",
            handle: async (input, permit) => {
              handled.push({
                command: input.command,
                sessionID: input.sessionID,
                arguments: input.arguments,
                active: permit?.isActive() ?? false,
              });
            },
          },
        },
      }),
      selection: readySelection(),
      agentModes: {},
      runSession: {
        runSession: async (id, work, signal) =>
          work(permitFor(id ?? "", signal)),
      },
      skillsDir: tmpDir,
    });

    const cmd = fake.commands.get("debug");
    assert.ok(cmd);
    await cmd.execute({
      sessionID: "ses-9" as any,
      prompt: { text: "investigate race" },
      delivery: "queue",
    });

    assert.deepEqual(handled, [
      {
        command: "debug",
        sessionID: "ses-9",
        arguments: "investigate race",
        active: true,
      },
    ]);
  });

  it("registers nothing when composed contributions and primaries are empty", async () => {
    const fake = createFakeTransformContext();
    const regs = await registerTransforms(fake.ctx, {
      composed: emptyComposed(),
      selection: readySelection({
        agents: [],
        primaries: [],
        orchestrator: undefined,
      }),
      agentModes: {},
      runSession: {
        runSession: async (id, work, signal) =>
          work(permitFor(id ?? "", signal)),
      },
      skillsDir: tmpDir,
    });
    assert.deepEqual(regs, []);
  });

  it("registers nothing when selection status is invalid even if primaries exist", async () => {
    const fake = createFakeTransformContext();
    const regs = await registerTransforms(fake.ctx, {
      composed: emptyComposed(),
      selection: readySelection({
        status: "invalid",
        primaries: ["mola"],
        orchestrator: undefined,
      }),
      agentModes: {},
      runSession: {
        runSession: async (id, work, signal) =>
          work(permitFor(id ?? "", signal)),
      },
      skillsDir: tmpDir,
    });
    assert.deepEqual(regs, []);
    assert.equal(fake.getDefaultAgent(), undefined);
  });

  it("updates pre-existing skills, warns on missing SKILL.md, and parses plain markdown", async () => {
    const skillDir = join(tmpDir, "existing-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "Plain content without frontmatter",
      "utf8",
    );

    assert.deepEqual(parseSkillMarkdown("Plain"), { content: "Plain" });

    const fake = createFakeTransformContext();
    fake.skills.set("existing-skill", {
      id: "existing-skill",
      name: "old-name",
      description: "old-desc",
      path: "/old/SKILL.md",
      content: "old-body",
    });

    await registerTransforms(fake.ctx, {
      composed: emptyComposed({
        skills: [{ name: "existing-skill" }, { name: "missing-skill" }],
      }),
      selection: readySelection({
        agents: [],
        primaries: [],
        orchestrator: undefined,
      }),
      agentModes: {},
      runSession: {
        runSession: async (id, work, signal) =>
          work(permitFor(id ?? "", signal)),
      },
      skillsDir: tmpDir,
    });

    assert.equal(
      fake.skills.get("existing-skill")?.content,
      "Plain content without frontmatter",
    );
    assert.equal(fake.skills.get("missing-skill"), undefined);
    assert.ok(
      _getBufferForTesting().some(
        (e) => e.event === "skill_file_missing" && e.skill === "missing-skill",
      ),
    );
  });

  it("throws Tool.Error when runSession returns undefined on aborted or stopped execution", async () => {
    const fake = createFakeTransformContext();
    await registerTransforms(fake.ctx, {
      composed: emptyComposed({
        tools: {
          compress: {
            name: "compress",
            description: "Compress messages",
            args: {},
            execute: async () => ({ text: "ok" }),
          },
        },
      }),
      selection: readySelection(),
      agentModes: {},
      runSession: {
        runSession: async () => undefined,
      },
      skillsDir: tmpDir,
    });

    const compress = fake.tools.get("compress");
    assert.ok(compress);
    await assert.rejects(
      async () =>
        compress.execute(
          {},
          {
            sessionID: "ses-stopped",
            id: "call-1",
            agent: "dolphin",
            messageID: "msg-1",
            signal: new AbortController().signal,
            progress: async () => {},
          },
        ),
      (err: unknown) =>
        err instanceof Tool.Error &&
        err.message === "Tool execution aborted or session stopped",
    );
  });

  it("rewrites plain JSON schema subagent definition without falling back to task", async () => {
    const fake = createFakeTransformContext();
    fake.tools.set("subagent", {
      name: "subagent",
      description: "Original description",
      input: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "Original prompt" },
          agent: { type: "string", description: "Untouched agent" },
        },
      },
      execute: async () => ({ content: "ok" }),
    });
    fake.tools.set("task", {
      name: "task",
      description: "Task description",
      input: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "Task prompt" },
        },
      },
      execute: async () => ({ content: "ok" }),
    });

    await registerTransforms(fake.ctx, {
      composed: emptyComposed({
        toolDefinition: [
          {
            name: "editDef",
            handle: (view: ToolDefinitionView) => {
              view.description = "Updated description";
              const args = view.args as Record<string, ToolArgDefinition>;
              args.prompt.description = "Updated prompt";
              args.added = { description: "Should not appear" };
            },
          },
        ],
      }),
      selection: readySelection({
        agents: [],
        primaries: [],
        orchestrator: undefined,
      }),
      agentModes: {},
      runSession: {
        runSession: async (id, work, signal) =>
          work(permitFor(id ?? "", signal)),
      },
      skillsDir: tmpDir,
    });

    await registerTransforms(fake.ctx, {
      composed: emptyComposed({
        toolDefinition: [
          {
            name: "clearDef",
            handle: (view: ToolDefinitionView) => {
              view.description = undefined;
            },
          },
        ],
      }),
      selection: readySelection({
        agents: [],
        primaries: [],
        orchestrator: undefined,
      }),
      agentModes: {},
      runSession: {
        runSession: async (id, work, signal) =>
          work(permitFor(id ?? "", signal)),
      },
      skillsDir: tmpDir,
    });

    const subagent = fake.tools.get("subagent");
    assert.ok(subagent);
    assert.equal(subagent.description, "Updated description");
    assert.equal(
      subagent.input.properties.prompt.description,
      "Updated prompt",
    );
    assert.equal(
      subagent.input.properties.agent.description,
      "Untouched agent",
    );
    assert.equal(subagent.input.properties.added, undefined);

    const task = fake.tools.get("task");
    assert.equal(task?.description, "Task description");
    assert.equal(task?.input.properties.prompt.description, "Task prompt");

    // When subagent is absent, task must not be updated either.
    fake.tools.delete("subagent");
    await registerTransforms(fake.ctx, {
      composed: emptyComposed({
        toolDefinition: [
          {
            name: "editDef",
            handle: (view: ToolDefinitionView) => {
              view.description = "Should not touch task";
            },
          },
        ],
      }),
      selection: readySelection({
        agents: [],
        primaries: [],
        orchestrator: undefined,
      }),
      agentModes: {},
      runSession: {
        runSession: async (id, work, signal) =>
          work(permitFor(id ?? "", signal)),
      },
      skillsDir: tmpDir,
    });
    assert.equal(fake.tools.get("task")?.description, "Task description");
  });
});
