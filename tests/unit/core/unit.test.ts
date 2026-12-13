import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Capabilities } from "../../../src/core/ports/index.js";
import type { TodoSource } from "../../../src/core/todo/source.js";
import {
  defineAgent,
  defineCommand,
  defineHook,
  definePromptAgent,
  defineSkill,
  defineTool,
  type UnitCaps,
} from "../../../src/core/unit.js";
import { facts } from "../../testkits/compose.js";

const CAPS: Partial<Capabilities> = {};

const ACTIVE_SET = facts();

const USES = facts({ tools: ["compress"] });

const TODO_SOURCE: TodoSource = async () => [];

describe("defineHook", () => {
  it("defaults every unnamed slot to an empty array", () => {
    const unit = defineHook({ name: "h", needs: [], create: () => ({}) });

    assert.deepEqual(unit.create(CAPS, ACTIVE_SET), {
      kind: "hook",
      afterExec: [],
      transform: [],
      textComplete: [],
      toolDefinition: [],
      delegation: [],
      onSettled: [],
    });
  });

  it("keeps the named slot and leaves omitted slots empty", () => {
    const handler = { name: "x", handle: async () => {} };
    const unit = defineHook({
      name: "h",
      needs: [],
      create: () => ({ afterExec: [handler] }),
    });

    const contributions = unit.create(CAPS, ACTIVE_SET);
    assert.deepEqual(contributions.afterExec, [handler]);
    assert.deepEqual(contributions.transform, []);
    assert.deepEqual(contributions.textComplete, []);
    assert.deepEqual(contributions.toolDefinition, []);
    assert.deepEqual(contributions.delegation, []);
    assert.deepEqual(contributions.onSettled, []);
  });

  it("honours an explicitly emptied slot", () => {
    const unit = defineHook({
      name: "h",
      needs: [],
      create: () => ({ onSettled: [] }),
    });

    assert.deepEqual(unit.create(CAPS, ACTIVE_SET).onSettled, []);
  });

  it("forwards the capability slice and the uses projection to the factory", () => {
    let seenCaps: unknown;
    let seenUses: unknown;
    const unit = defineHook({
      name: "h",
      needs: ["directory"],
      uses: ["tools"],
      create: (caps, uses) => {
        seenCaps = caps;
        seenUses = uses;
        return {};
      },
    });

    unit.create({ ...CAPS, directory: "/tmp/zoo" }, USES);

    assert.deepEqual(seenCaps, { directory: "/tmp/zoo" });
    assert.deepEqual(seenUses, { tools: ["compress"] });
  });

  it("projects only the facts the unit declared in uses", () => {
    let seenUses: unknown;
    const unit = defineHook({
      name: "h",
      needs: [],
      create: (_caps, uses) => {
        seenUses = uses;
        return {};
      },
    });

    unit.create(CAPS, USES);

    assert.deepEqual(seenUses, {});
  });

  it("keeps the descriptor's declared uses list", () => {
    const unit = defineHook({
      name: "h",
      needs: [],
      uses: ["agents", "tools"],
      create: () => ({}),
    });

    assert.deepEqual(unit.uses, ["agents", "tools"]);
  });

  it("keeps the descriptor's declared capability lists", () => {
    const unit = defineHook({
      name: "h",
      needs: ["directory"],
      wants: ["toolHost"],
      create: () => ({}),
    });

    assert.equal(unit.kind, "hook");
    assert.equal(unit.name, "h");
    assert.deepEqual(unit.needs, ["directory"]);
    assert.deepEqual(unit.wants, ["toolHost"]);
  });
});

describe("defineTool", () => {
  it("wraps the returned definition into a named tool contribution", () => {
    const execute = async () => ({ text: "ok" });
    const unit = defineTool({
      name: "t",
      needs: [],
      create: () => ({ description: "d", execute }),
    });

    assert.deepEqual(unit.create(CAPS, ACTIVE_SET), {
      kind: "tool",
      tools: [{ name: "t", description: "d", execute }],
    });
  });

  it("contributes exactly one tool named after the unit", () => {
    const unit = defineTool({
      name: "t",
      needs: [],
      create: () => ({
        description: "d",
        execute: async () => ({ text: "ok" }),
      }),
    });

    const contributions = unit.create(CAPS, ACTIVE_SET);

    assert.equal(contributions.tools.length, 1);
    assert.equal(contributions.tools[0]?.name, "t");
  });

  it("forwards the capability slice and the uses projection to the factory", () => {
    let seenCaps: unknown;
    let seenUses: unknown;
    const unit = defineTool({
      name: "t",
      needs: ["toolHost"],
      uses: ["tools"],
      create: (caps, uses) => {
        seenCaps = caps;
        seenUses = uses;
        return { description: "d", execute: async () => ({ text: "ok" }) };
      },
    });

    unit.create({ ...CAPS, toolHost: {} as never }, USES);

    assert.deepEqual(seenCaps, { toolHost: {} });
    assert.deepEqual(seenUses, { tools: ["compress"] });
  });
});

describe("defineAgent", () => {
  it("contributes exactly one agent named after the unit", () => {
    const unit = defineAgent({
      name: "dolphin",
      needs: [],
      create: () => ({ prompt: "PROMPT" }),
    });

    assert.deepEqual(unit.create(CAPS, ACTIVE_SET), {
      kind: "agent",
      agents: [{ name: "dolphin", prompt: "PROMPT" }],
    });
  });
});

describe("definePromptAgent", () => {
  it("contributes the prompt under the unit's own name", () => {
    const unit = definePromptAgent("beaver", "PROMPT");

    assert.equal(unit.kind, "agent");
    assert.equal(unit.name, "beaver");
    assert.deepEqual(unit.needs, []);
    assert.deepEqual(unit.wants, []);
    assert.deepEqual(unit.create(CAPS, ACTIVE_SET), {
      kind: "agent",
      agents: [{ name: "beaver", prompt: "PROMPT" }],
    });
  });
});

describe("UnitCaps", () => {
  it("makes every needs key required", () => {
    const _withoutNeed = (): UnitCaps<["directory"], []> =>
      // @ts-expect-error
      ({});
    const withNeed = (): UnitCaps<["directory"], []> => ({
      directory: "/tmp/zoo",
    });

    assert.deepEqual(withNeed(), { directory: "/tmp/zoo" });
  });

  it("leaves every wants key optional", () => {
    const withoutWant: UnitCaps<[], ["toolHost"]> = {};
    const withoutWantPort: UnitCaps<[], ["todoSource"]> = {};

    assert.deepEqual(withoutWant, {});
    assert.deepEqual(withoutWantPort, {});
  });

  it("excludes a capability key the unit did not declare", () => {
    const _withUndeclaredPort = (): UnitCaps<["directory"], []> => ({
      directory: "/tmp/zoo",
      // @ts-expect-error
      toolHost: {},
    });
  });
});

describe("define* — needs declaration", () => {
  it("types a needed catalog key as present in the factory slice", () => {
    const unit = defineHook({
      name: "probe",
      needs: ["todoSource"],
      create: (caps) => {
        const source: TodoSource = caps.todoSource;
        return {
          afterExec: [
            {
              name: "probe",
              handle: () => {
                source("s");
              },
            },
          ],
        };
      },
    });

    const contributions = unit.create({ todoSource: TODO_SOURCE }, ACTIVE_SET);

    assert.equal(contributions.afterExec.length, 1);
  });

  it("rejects a definition that omits needs", () => {
    const definitions = [
      () =>
        // @ts-expect-error
        defineAgent({ name: "a", create: () => ({ prompt: "p" }) }),
      () =>
        // @ts-expect-error
        defineSkill({
          name: "s",
          create: () => ({ kind: "skill", skills: [] }),
        }),
      () =>
        // @ts-expect-error
        defineHook({ name: "h", create: () => ({}) }),
      () =>
        // @ts-expect-error
        defineTool({
          name: "t",
          create: () => ({
            description: "d",
            execute: async () => ({ text: "ok" }),
          }),
        }),
      () =>
        // @ts-expect-error
        defineCommand({
          name: "c",
          create: () => ({ kind: "command", commands: [] }),
        }),
    ];

    assert.equal(definitions.length, 5);
  });

  it("defaults omitted requires to empty and preserves declared requires", () => {
    const refs = [{ kind: "tool" as const, name: "compress" }];
    const defaulted = [
      defineAgent({ name: "a", needs: [], create: () => ({ prompt: "p" }) }),
      definePromptAgent("pa", "p"),
      defineSkill({
        name: "s",
        needs: [],
        create: () => ({ kind: "skill", skills: [] }),
      }),
      defineHook({ name: "h", needs: [], create: () => ({}) }),
      defineTool({
        name: "t",
        needs: [],
        create: () => ({
          description: "d",
          execute: async () => ({ text: "ok" }),
        }),
      }),
      defineCommand({
        name: "c",
        needs: [],
        create: () => ({ kind: "command", commands: [] }),
      }),
    ];
    for (const unit of defaulted) {
      assert.deepEqual(unit.requires, []);
    }

    const declared = [
      defineAgent({
        name: "a",
        needs: [],
        requires: refs,
        create: () => ({ prompt: "p" }),
      }),
      defineSkill({
        name: "s",
        needs: [],
        requires: refs,
        create: () => ({ kind: "skill", skills: [] }),
      }),
      defineHook({
        name: "h",
        needs: [],
        requires: refs,
        create: () => ({}),
      }),
      defineTool({
        name: "t",
        needs: [],
        requires: refs,
        create: () => ({
          description: "d",
          execute: async () => ({ text: "ok" }),
        }),
      }),
      defineCommand({
        name: "c",
        needs: [],
        requires: refs,
        create: () => ({ kind: "command", commands: [] }),
      }),
    ];
    for (const unit of declared) {
      assert.deepEqual(unit.requires, refs);
    }
  });
});

describe("capability ports — consumer surface", () => {
  it("exposes only the run operations the subagent tool writes", () => {
    const _consumeRuns = (runs: Capabilities["runs"]): void => {
      runs.start({ id: "run-1", agent: "lynx", parentSession: "s1" });
      runs.update("run-1", { currentTool: "read" });
      runs.finish("run-1", { status: "done" });
      // @ts-expect-error
      runs.createScope();
    };
  });

  it("exposes only the todo-store operations the todo tool calls", () => {
    const _consumeTodoStore = (store: Capabilities["todoStore"]): void => {
      void store.serialize(async () => {
        const phases = await store.get("s1");
        store.set("s1", phases);
      });
      // @ts-expect-error
      store.invalidate("s1");
    };
  });
});
