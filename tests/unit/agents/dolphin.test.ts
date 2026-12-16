import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDolphinPrompt, unit } from "../../../src/agents/dolphin.js";
import { ORCHESTRATOR_AGENT_NAME } from "../../../src/core/orchestrator.js";
import type { Capabilities } from "../../../src/core/ports/index.js";
import { facts } from "../../testkits/compose.js";

const DEPS: Partial<Capabilities> = {
  limits: {},
  contextConfig: {},
  directory: "",
  resolveAgent: () => undefined,
};

const POLY_AGENTS: readonly string[] = [
  "dolphin",
  "mola",
  "beaver",
  "lynx",
  "spider",
  "eagle",
  "kiwi",
];

const MONO_AGENTS: readonly string[] = ["dolphin", "mola"];

const CONTINUATION_NOTE =
  "- 本轮结束时仍有未完成的待办事项，系统会自动唤醒你继续工作，并受有限的提醒次数约束。不要为了结束本轮而仓促收尾。如需用户作出决定才能继续，请使用结构化的 ask/question 工具提问；直接以纯文本提问可能无法暂停自动续写。";

function section(text: string, name: string): string {
  const match = new RegExp(`<${name}>[\\s\\S]*?</${name}>`).exec(text);
  assert.ok(match, `<${name}> section must exist`);
  return match[0];
}

function assertSectionOrder(text: string, names: string[]): void {
  let previous = -1;
  for (const name of names) {
    const current = text.indexOf(`<${name}>`);
    assert.ok(current > previous, `<${name}> must follow the previous section`);
    previous = current;
  }
}

describe("buildDolphinPrompt", () => {
  it("poly prompt contains the global routing contract", () => {
    const poly = buildDolphinPrompt(POLY_AGENTS);
    assert.ok(poly.includes("<Agents>"));
    assert.ok(poly.includes("**beaver** — 代码实现"));
    assert.ok(poly.includes("**lynx** — 只读代码库探索"));
    assert.ok(poly.includes("**spider** — 只读网页调研"));
    assert.ok(poly.includes("**SUMMARY:**"));
    assert.ok(poly.includes("全局判断和交付连续性的有限资源"));
    assert.ok(poly.includes("可验收的结果"));
    assert.ok(poly.includes("交付单元"));
    assert.ok(poly.includes("工具调用不是交付结果"));
    assert.ok(poly.includes("不要用模型记忆替代事实"));
    assert.ok(poly.includes("未经核验的 URL"));
    assert.ok(poly.includes("路由记录：交付单元"));
    assert.ok(poly.includes("自行决定执行方式"));
    assert.ok(poly.includes("| **当前 agent** |"));
    assert.ok(poly.includes("| **职责匹配的子 agent** |"));
    assert.ok(poly.includes("没有职责匹配的子 agent"));
    assert.ok(poly.includes("停止条件"));
    assert.ok(poly.includes("结合已消耗和后续预期的主上下文占用，及时止损"));
    assert.ok(poly.includes("只读探索子 agent"));
    assert.ok(poly.includes("只对关键结论做定点核验"));
    assert.ok(!poly.includes("代码库搜索示例："));
    assert.ok(!poly.includes("## 判断工作类型"));
  });

  it("each leaf agent enables the poly variant", () => {
    for (const agent of ["beaver", "lynx", "spider", "eagle", "kiwi"]) {
      assert.ok(
        buildDolphinPrompt(["dolphin", "mola", agent]).includes("<Agents>"),
        `${agent} must enable the poly variant`,
      );
    }
  });

  it("poly agent inventory follows the selected agents", () => {
    const prompt = buildDolphinPrompt(["dolphin", "mola", "beaver"]);
    assert.ok(prompt.includes("**beaver** — 代码实现"));
    assert.ok(!prompt.includes("lynx"));
    assert.ok(!prompt.includes("spider"));
    assert.ok(!prompt.includes("eagle"));
    assert.ok(!prompt.includes("kiwi"));

    const lynxOnly = buildDolphinPrompt(["dolphin", "mola", "lynx"]);
    assert.ok(lynxOnly.includes("**lynx** — 只读代码库探索"));
    assert.ok(!lynxOnly.includes("beaver"));
  });

  it("mono variant removes delegation content and tools", () => {
    const mono = buildDolphinPrompt(MONO_AGENTS);
    assert.ok(!mono.includes("<Agents>"));
    assert.ok(!mono.includes("task("));
    assert.ok(!/eagle/i.test(mono));
    assert.ok(!mono.includes("kiwi"));
    assert.ok(!mono.includes("wiki-ingest"));
    assert.ok(!mono.includes("code-review"));
    assert.ok(!mono.includes("<Tools>"));
  });

  it("mono variant keeps the core sections without a phased checklist", () => {
    const mono = buildDolphinPrompt(MONO_AGENTS);
    for (const name of ["Role", "Contract", "Workflow"]) {
      assert.ok(mono.includes(`<${name}>`), `<${name}> section must exist`);
    }
    const workflow = section(mono, "Workflow");
    assert.ok(!workflow.includes("## Phase"));
    for (const line of workflow.split("\n")) {
      assert.ok(!line.startsWith("|"));
      assert.ok(!line.startsWith("- [ ]"));
    }
  });

  it("aligns poly section order and keeps its rules in place", () => {
    const poly = buildDolphinPrompt(POLY_AGENTS);

    assertSectionOrder(poly, [
      "Role",
      "Agents",
      "Workflow",
      "Communication",
      "Contract",
    ]);
    assert.ok(!poly.includes("<Anti-Patterns>"));
    assert.ok(section(poly, "Workflow").includes("每轮开始时"));
    assert.ok(section(poly, "Workflow").includes("重新核对"));
    assert.ok(!section(poly, "Workflow").includes("阶段 0"));
    assert.ok(!section(poly, "Communication").includes("不发送"));
  });

  it("both variants use the shared Chinese communication guidance", () => {
    const poly = buildDolphinPrompt(POLY_AGENTS);
    const mono = buildDolphinPrompt(MONO_AGENTS);
    assert.equal(
      section(poly, "Communication"),
      section(mono, "Communication"),
    );
    assert.ok(
      section(mono, "Communication").includes(
        "- 不使用空洞的夸奖、过度道歉或模糊的自我辩护",
      ),
    );
    assert.ok(!poly.includes("**No flattery.**"));
    assert.ok(section(mono, "Role").includes("你是 dolphin"));
    assert.ok(section(mono, "Workflow").includes("先复现并确认根因"));
    assert.ok(section(mono, "Contract").includes("没有证据就**不能**算完成"));
  });

  it("an empty agent selection keeps the mono variant", () => {
    assert.ok(!buildDolphinPrompt([]).includes("<Agents>"));
  });

  it("places the continuation note in both contracts and routes decisions through ask", () => {
    const polyContract = section(buildDolphinPrompt(POLY_AGENTS), "Contract");
    assert.ok(polyContract.includes(CONTINUATION_NOTE));
    assert.ok(
      polyContract.indexOf("没有证据就") <
        polyContract.indexOf(CONTINUATION_NOTE),
    );

    const monoContract = section(buildDolphinPrompt(MONO_AGENTS), "Contract");
    assert.ok(monoContract.includes(CONTINUATION_NOTE));
    assert.ok(
      monoContract.indexOf("没有证据就") <
        monoContract.indexOf(CONTINUATION_NOTE),
    );

    for (const agents of [POLY_AGENTS, MONO_AGENTS]) {
      const prompt = buildDolphinPrompt(agents);
      assert.ok(prompt.includes("使用结构化的 ask/question 工具提问"));
      assert.ok(!prompt.includes("{{"));
    }
  });

  it("unit descriptor passes the agents projection to the builder", () => {
    assert.equal(
      unit.create(DEPS, facts({ agents: POLY_AGENTS })).agents[0].prompt,
      buildDolphinPrompt(POLY_AGENTS),
    );
    assert.equal(
      unit.create(DEPS, facts({ agents: MONO_AGENTS })).agents[0].prompt,
      buildDolphinPrompt(MONO_AGENTS),
    );
  });

  it("unit descriptor contributes only name, description, and prompt", () => {
    const [contribution] = unit.create(
      DEPS,
      facts({ agents: POLY_AGENTS }),
    ).agents;
    assert.deepEqual(Object.keys(contribution).sort(), [
      "description",
      "name",
      "prompt",
    ]);
  });
});

describe("dolphin base wording", () => {
  const BASE_WORKFLOW = "你比较取得完整结果的主上下文成本，自行决定执行方式：";
  const BASE_CONTRACT =
    "- 亲自处理触及停止条件时，**必须**停下来重新路由进行评估。";
  const GPT_WORKFLOW =
    "- 获取新证据：先用低成本方式确认材料的规模、范围和筛选难度；";
  const GPT_CONTRACT = "- 职责匹配只决定可以委派给谁，不决定一定委派或不委派；";

  it("ships the base wording in the default poly prompt", () => {
    const poly = buildDolphinPrompt(POLY_AGENTS);
    assert.ok(poly.includes(BASE_WORKFLOW));
    assert.ok(poly.includes(BASE_CONTRACT));
    assert.ok(!poly.includes(GPT_WORKFLOW));
    assert.ok(!poly.includes(GPT_CONTRACT));
  });
});

describe("dolphin agent descriptor name", () => {
  it("matches the orchestrator agent-name invariant", () => {
    assert.equal(unit.name, ORCHESTRATOR_AGENT_NAME);
  });

  it("contributes exactly the orchestrator-named agent", () => {
    const names = unit
      .create(DEPS, facts({ agents: POLY_AGENTS }))
      .agents.map((agent) => agent.name);
    assert.deepEqual(names, [ORCHESTRATOR_AGENT_NAME]);
  });
});
