import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  resetHydration,
  waitForHydration,
} from "../../../../../src/adapters/pi/hydrate.js";
import {
  type PiRenderContextLike,
  renderCall,
  renderResult,
} from "../../../../../src/adapters/pi/tui/card.js";
import { hueToPiColor } from "../../../../../src/adapters/pi/tui/theme.js";
import {
  createRunRegistry,
  type RunRegistry,
} from "../../../../../src/core/subagent/registry.js";
import { makeTheme } from "../../../../testkits/theme.js";

interface Renderable {
  render(width: number): string[];
}

const THEME = makeTheme();

function renderComponent(component: unknown, width: number): string[] {
  const c = component as Renderable;
  return c.render(width).map(stripTags);
}

function stripTags(s: string): string {
  return s.replace(/\[\/?[a-z0-9]+\]/g, "").replace(/<\/?[a-z0-9]+>/g, "");
}

function streamed(text: string): {
  content: { type: string; text: string }[];
} {
  return { content: [{ type: "text", text }] };
}

async function writeSessionFile(message: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zoo-card-"));
  const path = join(dir, "child.jsonl");
  await writeFile(
    path,
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "ses-card",
        timestamp: "2026-08-31T00:00:00.000Z",
        cwd: "/tmp",
      }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-08-31T00:00:00.000Z",
        message,
      }),
    ].join("\n"),
    "utf-8",
  );
  return path;
}

function toolContext(
  toolCallId: string,
  extra?: Partial<PiRenderContextLike>,
): PiRenderContextLike {
  return { toolCallId, state: {}, ...extra };
}

let runs: RunRegistry = createRunRegistry();

beforeEach(() => {
  runs = createRunRegistry();
});

afterEach(() => {
  resetHydration();
});

describe("pi hueToPiColor", () => {
  it("maps success / error / muted to pi's status colors", () => {
    assert.equal(hueToPiColor("success"), "success");
    assert.equal(hueToPiColor("error"), "error");
    assert.equal(hueToPiColor("muted"), "dim");
  });

  it("maps running to the warning color and accent to accent", () => {
    assert.equal(hueToPiColor("running"), "warning");
    assert.equal(hueToPiColor("accent"), "accent");
  });
});

describe("pi renderCall", () => {
  it("renders one title line while partial (running title)", () => {
    const container = renderCall(
      { agent: "beaver", description: "编写单元测试" },
      { isPartial: true },
      runs,
    );
    const lines = renderComponent(container, 80);
    assert.equal(
      lines.filter((l) => l.includes("subagent(")).length,
      1,
      `running renderCall must render exactly one title, got: ${lines.join(" | ")}`,
    );
  });

  it("yields the title on the terminal render (empty output)", () => {
    const container = renderCall(
      { agent: "beaver", description: "编写单元测试" },
      { isPartial: false },
      runs,
    );
    const lines = renderComponent(container, 80);
    assert.equal(
      lines.filter((l) => l.includes("subagent(")).length,
      0,
      `terminal renderCall must render no title, got: ${lines.join(" | ")}`,
    );
  });

  it("animates the spinner glyph across rebuilds (frame from shared state)", () => {
    const state: { frame?: number } = {};
    const glyphs: string[] = [];
    for (let i = 0; i < 3; i++) {
      const container = renderCall(
        { agent: "mola", description: "计划" },
        { isPartial: true, state },
        runs,
      );
      const line = renderComponent(container, 80)[0] ?? "";
      glyphs.push(line.trim().charAt(0));
      state.frame = (state.frame ?? 0) + 1;
    }
    assert.ok(
      new Set(glyphs).size > 1,
      `spinner glyph must change across frames, got: ${JSON.stringify(glyphs)}`,
    );
  });

  it("renders the model badge from the registry run when known", () => {
    runs.start({ id: "tc-model", agent: "beaver", parentSession: "main-1" });
    runs.update("tc-model", { model: "openai/gpt-codex" });
    const container = renderCall(
      { agent: "beaver", description: "写测试" },
      toolContext("tc-model", { isPartial: true }),
      runs,
    );
    const lines = renderComponent(container, 80);
    assert.ok(
      lines.some(
        (l) =>
          l.includes("subagent(beaver)") &&
          l.includes("写测试") &&
          l.includes("gpt-codex"),
      ),
      lines.join(" | "),
    );
  });

  it("omits the model segment when the run has resolved no model", () => {
    runs.start({ id: "tc-nomodel", agent: "beaver", parentSession: "main-1" });
    const container = renderCall(
      { agent: "beaver", description: "写测试" },
      toolContext("tc-nomodel", { isPartial: true }),
      runs,
    );
    const lines = renderComponent(container, 80);
    assert.ok(
      lines.some((l) => l.includes("subagent(beaver)") && l.includes("写测试")),
      `agent + description must render: ${lines.join(" | ")}`,
    );
    assert.ok(
      !lines.some((l) => l.includes("model")),
      `no model segment when unresolved: ${lines.join(" | ")}`,
    );
  });
});

describe("pi renderResult — structured projection from the run log", () => {
  it("running body projects current tool, tool calls, outputs and stats — never a title", () => {
    const run = runs.start({
      id: "tc-live",
      agent: "beaver",
      parentSession: "main-1",
      label: "实现",
      startedAt: 1_700_000_000_000,
    });
    run.log.appendToolStart("bash", { command: "ls -la" }, 1);
    run.log.appendToolEnd("bash", [{ type: "text", text: "ok" }], false, 2);
    run.log.appendMessage([{ type: "text", text: "working on it" }]);
    runs.update("tc-live", { currentTool: "edit" });

    const component = renderResult(
      streamed("one-line progress text"),
      { isPartial: true },
      THEME,
      toolContext("tc-live"),
      runs,
    );
    const lines = renderComponent(component, 80);
    const body = lines.filter((l) => l.length > 0);
    assert.ok(
      body.some((l) => l.includes("edit")),
      `current tool line expected: ${body.join(" | ")}`,
    );
    assert.ok(
      body.some((l) => l.includes("→ $ ls -la")),
      `summarized tool call expected: ${body.join(" | ")}`,
    );
    assert.ok(
      body.some((l) => l.includes("working on it")),
      `assistant output expected: ${body.join(" | ")}`,
    );
    assert.ok(
      body.some((l) => l.includes("⟳ 1 turn · 1 tool")),
      `stats line expected: ${body.join(" | ")}`,
    );
    assert.equal(
      body.filter((l) => l.includes("subagent(")).length,
      0,
      `running body must not render a title: ${body.join(" | ")}`,
    );
    assert.ok(
      !body.some((l) => l.includes("one-line progress text")),
      `streamed progress text must not leak once the log drives the card: ${body.join(" | ")}`,
    );
  });

  it("collapsed windows each region to GLANCE_LINES, expanded shows all", () => {
    const run = runs.start({
      id: "tc-window",
      agent: "beaver",
      parentSession: "main-1",
    });
    for (let i = 1; i <= 5; i++) {
      run.log.appendToolStart("bash", { command: `cmd${i}` }, i);
    }
    const collapsed = renderComponent(
      renderResult(
        streamed(""),
        { isPartial: true },
        THEME,
        toolContext("tc-window"),
        runs,
      ),
      80,
    ).filter((l) => l.includes("→"));
    assert.equal(collapsed.length, 3, `collapsed: ${collapsed.join(" | ")}`);
    assert.ok(collapsed.some((l) => l.includes("$ cmd3")));
    assert.ok(collapsed.some((l) => l.includes("$ cmd4")));
    assert.ok(collapsed.some((l) => l.includes("$ cmd5")));
    assert.ok(!collapsed.some((l) => l.includes("$ cmd1")));

    const expanded = renderComponent(
      renderResult(
        streamed(""),
        { isPartial: true, expanded: true },
        THEME,
        toolContext("tc-window"),
        runs,
      ),
      80,
    ).filter((l) => l.includes("→"));
    assert.equal(expanded.length, 5, `expanded: ${expanded.join(" | ")}`);
    assert.ok(expanded.some((l) => l.includes("$ cmd1")));
  });

  it("renders terminal state ● with stats badge and preview of the final text", async () => {
    const sessionPath = await writeSessionFile({
      role: "assistant",
      content: [{ type: "text", text: "line one\nline two" }],
      timestamp: 1500,
    });
    const run = runs.start({
      id: "tc-done",
      agent: "lynx",
      parentSession: "main-1",
      startedAt: 1000,
    });
    run.log.appendMessage([{ type: "text", text: "line one\nline two" }]);
    runs.finish("tc-done", { status: "done", endedAt: 2000 });
    const result = {
      content: [{ type: "text", text: "" }],
      details: { sessionPath },
    };

    const first = renderComponent(
      renderResult(
        result,
        { isPartial: false },
        THEME,
        toolContext("tc-done"),
        runs,
      ),
      80,
    );
    assert.ok(
      first.some((l) => l.includes("restoring")),
      `placeholder expected: ${first.join(" | ")}`,
    );
    await waitForHydration("tc-done");
    const lines = renderComponent(
      renderResult(
        result,
        { isPartial: false },
        THEME,
        toolContext("tc-done"),
        runs,
      ),
      80,
    ).filter((l) => l.length > 0);
    assert.ok(
      lines.some(
        (l) =>
          l.startsWith("● subagent(lynx)") && l.includes("⟳ 1 turn · 0 tools"),
      ),
      `terminal title with stats expected: ${lines.join(" | ")}`,
    );
    assert.ok(lines.some((l) => l.includes("line one")));
    assert.ok(
      !lines.some((l) => l.includes("line two")),
      `collapsed must preview a single line: ${lines.join(" | ")}`,
    );
  });

  it("expanded terminal renders the full final text through markdown", async () => {
    const sessionPath = await writeSessionFile({
      role: "assistant",
      content: [{ type: "text", text: "# heading\n\nbody paragraph" }],
      timestamp: 1500,
    });
    const run = runs.start({
      id: "tc-exp",
      agent: "lynx",
      parentSession: "main-1",
    });
    run.log.appendMessage([
      { type: "text", text: "# heading\n\nbody paragraph" },
    ]);
    runs.finish("tc-exp", { status: "done" });
    const result = {
      content: [{ type: "text", text: "" }],
      details: { sessionPath },
    };
    const first = renderComponent(
      renderResult(
        result,
        { isPartial: false, expanded: true },
        THEME,
        toolContext("tc-exp"),
        runs,
      ),
      80,
    );
    assert.ok(
      first.some((l) => l.includes("restoring")),
      `placeholder expected: ${first.join(" | ")}`,
    );
    await waitForHydration("tc-exp");
    const lines = renderComponent(
      renderResult(
        result,
        { isPartial: false, expanded: true },
        THEME,
        toolContext("tc-exp"),
        runs,
      ),
      80,
    );
    assert.ok(lines.some((l) => l.includes("heading")));
    assert.ok(lines.some((l) => l.includes("body paragraph")));
  });

  it("terminal error state renders ■ with the failure reason", () => {
    const run = runs.start({
      id: "tc-err",
      agent: "beaver",
      parentSession: "main-1",
    });
    run.log.appendMessage([{ type: "text", text: "partial work" }]);
    runs.finish("tc-err", { status: "error", error: "provider exploded" });
    const lines = renderComponent(
      renderResult(
        streamed("delivered error text"),
        { isPartial: false },
        THEME,
        toolContext("tc-err"),
        runs,
      ),
      80,
    );
    assert.ok(
      lines.some((l) => l.startsWith("■ subagent(beaver)")),
      lines.join(" | "),
    );
    assert.ok(
      lines.some((l) => l.includes("provider exploded")),
      lines.join(" | "),
    );
  });

  it("terminal aborted state renders ■ (muted square)", () => {
    runs.start({
      id: "tc-abort",
      agent: "beaver",
      parentSession: "main-1",
    });
    runs.finish("tc-abort", { status: "aborted" });
    const lines = renderComponent(
      renderResult(
        streamed(""),
        { isPartial: false },
        THEME,
        toolContext("tc-abort"),
        runs,
      ),
      80,
    );
    assert.ok(
      lines.some((l) => l.startsWith("■ subagent(beaver)")),
      lines.join(" | "),
    );
  });

  it("colors the terminal title's status dot, never the body", () => {
    const run = runs.start({
      id: "tc-hue",
      agent: "beaver",
      parentSession: "main-1",
    });
    run.log.appendMessage([{ type: "text", text: "partial work" }]);
    runs.finish("tc-hue", { status: "error", error: "provider exploded" });
    const component = renderResult(
      streamed(""),
      { isPartial: false },
      THEME,
      toolContext("tc-hue"),
      runs,
    );
    const raw = (component as Renderable).render(80);
    const title = raw.find((l) => l.includes("subagent(beaver)"));
    assert.ok(title !== undefined, `title expected: ${raw.join(" | ")}`);
    assert.ok(
      title.includes(`<${hueToPiColor("error")}>■</${hueToPiColor("error")}>`),
      `the status square must carry the error hue: ${title}`,
    );
    assert.ok(
      title.includes(">■</error> subagent(beaver)"),
      `the rest of the title must stay default-colored: ${title}`,
    );
    const body = raw.filter((l) => l !== title && l.trim().length > 0);
    assert.ok(
      body.some((l) => l.includes("provider exploded")),
      `error reason expected: ${body.join(" | ")}`,
    );
    assert.ok(
      body.every((l) => !/<[a-z]+>/.test(l)),
      `body lines must stay uncolored: ${body.join(" | ")}`,
    );
  });

  it("terminal title carries the resolved model badge", () => {
    const run = runs.start({
      id: "tc-tmodel",
      agent: "beaver",
      parentSession: "main-1",
    });
    runs.update("tc-tmodel", { model: "anthropic/claude-opus" });
    run.log.appendMessage([{ type: "text", text: "done" }]);
    runs.finish("tc-tmodel", { status: "done" });
    const lines = renderComponent(
      renderResult(
        streamed(""),
        { isPartial: false },
        THEME,
        toolContext("tc-tmodel"),
        runs,
      ),
      80,
    );
    assert.ok(
      lines.some(
        (l) => l.startsWith("● subagent(beaver)") && l.includes("claude-opus"),
      ),
      lines.join(" | "),
    );
  });

  it("renders nested child rows via childrenOf", () => {
    runs.start({
      id: "tc-parent",
      agent: "beaver",
      parentSession: "main-1",
      childSession: "child-1",
    });
    runs.start({ id: "tc-child", agent: "lynx", parentSession: "child-1" });
    const lines = renderComponent(
      renderResult(
        streamed(""),
        { isPartial: true },
        THEME,
        toolContext("tc-parent"),
        runs,
      ),
      80,
    );
    assert.ok(
      lines.some((l) => l.includes("lynx") && /[├└]/.test(l)),
      `nested child row expected: ${lines.join(" | ")}`,
    );
  });

  it("renders nested child rows at every depth, not only the first", () => {
    runs.start({
      id: "tc-deep-parent",
      agent: "beaver",
      parentSession: "main-1",
      childSession: "deep-1",
    });
    runs.start({
      id: "tc-deep-child",
      agent: "lynx",
      parentSession: "deep-1",
      childSession: "deep-2",
      startedAt: 10,
    });
    runs.start({
      id: "tc-deep-grand",
      agent: "spider",
      parentSession: "deep-2",
      startedAt: 20,
    });
    const lines = renderComponent(
      renderResult(
        streamed(""),
        { isPartial: true },
        THEME,
        toolContext("tc-deep-parent"),
        runs,
      ),
      80,
    );
    assert.ok(
      lines.some((l) => /^└─ \S+ subagent\(lynx\)/.test(l.trimEnd())),
      `child row expected: ${lines.join(" | ")}`,
    );
    assert.ok(
      lines.some((l) => /^ {3}└─ \S+ subagent\(spider\)/.test(l.trimEnd())),
      `grandchild row expected: ${lines.join(" | ")}`,
    );
  });

  it("badges a successful title with a grandchild failure", () => {
    runs.start({
      id: "tc-badge-parent",
      agent: "beaver",
      parentSession: "main-1",
      childSession: "badge-1",
    });
    runs.start({
      id: "tc-badge-child",
      agent: "lynx",
      parentSession: "badge-1",
      childSession: "badge-2",
      startedAt: 10,
    });
    runs.start({
      id: "tc-badge-grand",
      agent: "spider",
      parentSession: "badge-2",
      startedAt: 20,
    });
    runs.finish("tc-badge-child", { status: "done" });
    runs.finish("tc-badge-grand", { status: "error" });
    runs.finish("tc-badge-parent", { status: "done" });
    const lines = renderComponent(
      renderResult(
        streamed(""),
        { isPartial: false },
        THEME,
        toolContext("tc-badge-parent"),
        runs,
      ),
      200,
    );
    assert.ok(
      lines[0].includes("■ 1 failed"),
      `grandchild failure badge expected: ${lines.join(" | ")}`,
    );
  });

  it("back-fills a restored card's children lazily after a registry rebuild", async () => {
    const sessionPath = await writeSessionFile({
      role: "assistant",
      content: [{ type: "text", text: "restored answer" }],
      timestamp: 1500,
    });
    const result = {
      content: [{ type: "text", text: "" }],
      details: { sessionPath },
    };
    const context = toolContext("tc-backfill", {
      args: { agent: "beaver", description: "实现" },
    });
    renderComponent(
      renderResult(result, { isPartial: false }, THEME, context, runs),
      80,
    );
    await waitForHydration("tc-backfill");
    const component = renderResult(
      result,
      { isPartial: false },
      THEME,
      context,
      runs,
    );
    runs.start({
      id: "tc-backfill",
      agent: "beaver",
      parentSession: "main-1",
      childSession: "backfill-child",
      startedAt: 1000,
    });
    runs.start({
      id: "tc-backfill-child",
      agent: "lynx",
      parentSession: "backfill-child",
      startedAt: 1200,
    });
    const lines = renderComponent(component, 80);
    assert.ok(
      lines.some((l) => l.includes("lynx") && /[├└]/.test(l)),
      `lazily back-filled child row expected: ${lines.join(" | ")}`,
    );
  });

  it("stops the spinner timer once the registry run is terminal", () => {
    runs.start({ id: "tc-stop", agent: "beaver", parentSession: "main-1" });
    runs.finish("tc-stop", { status: "done" });
    let invalidations = 0;
    const state: Record<string, unknown> = {};
    renderResult(
      streamed(""),
      { isPartial: true },
      THEME,
      toolContext("tc-stop", {
        state,
        invalidate: () => {
          invalidations += 1;
        },
      }),
      runs,
    );
    const timer = state.spinnerTimer as { hasRef?: () => boolean } | undefined;
    assert.equal(
      timer,
      undefined,
      "no animation timer may run while the run is terminal even if a late " +
        "partial render arrives",
    );
    assert.equal(invalidations, 0);
  });

  it("upgrades a scanner-rebuilt empty run with the hydrated log", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zoo-card-"));
    const sessionPath = join(dir, "child.jsonl");
    await writeFile(
      sessionPath,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "ses-scan",
          timestamp: "2026-08-31T00:00:00.000Z",
          cwd: "/tmp",
        }),
        JSON.stringify({
          type: "message",
          id: "m1",
          parentId: null,
          timestamp: "2026-08-31T00:00:00.000Z",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "restored scanner answer" }],
            timestamp: 5000,
          },
        }),
      ].join("\n"),
      "utf-8",
    );
    runs.start({
      id: "tc-scanned",
      agent: "spider",
      parentSession: "main-1",
      startedAt: 1000,
    });
    runs.finish("tc-scanned", { status: "done", endedAt: 6000 });
    const context = toolContext("tc-scanned");
    const result = {
      content: [{ type: "text", text: "delivered" }],
      details: { sessionPath },
    };
    const first = renderComponent(
      renderResult(result, { isPartial: false }, THEME, context, runs),
      80,
    );
    assert.ok(
      first.some((l) => l.includes("restoring")),
      `placeholder expected: ${first.join(" | ")}`,
    );
    await waitForHydration("tc-scanned");
    const second = renderComponent(
      renderResult(result, { isPartial: false }, THEME, context, runs),
      80,
    ).filter((l) => l.length > 0);
    assert.ok(
      second.some(
        (l) => l.startsWith("● subagent(spider)") && l.includes("0:05"),
      ),
      `run meta (real lifecycle) + hydrated body expected: ${second.join(" | ")}`,
    );
    assert.ok(
      second.some((l) => l.includes("restored scanner answer")),
      second.join(" | "),
    );
  });

  it("hydrates a terminal run from run.sessionPath on a partial render racing the finish", async () => {
    const sessionPath = await writeSessionFile({
      role: "assistant",
      content: [{ type: "text", text: "the final answer" }],
      timestamp: 1500,
    });
    const run = runs.start({
      id: "tc-raced",
      agent: "lynx",
      parentSession: "main-1",
      startedAt: 1000,
    });
    run.log.appendMessage([{ type: "text", text: "the final answer" }]);
    runs.finish("tc-raced", { status: "done", endedAt: 2000, sessionPath });
    const result = { content: [] };

    const first = renderComponent(
      renderResult(
        result,
        { isPartial: true },
        THEME,
        toolContext("tc-raced"),
        runs,
      ),
      80,
    );
    assert.ok(
      first.some((l) => l.includes("restoring")),
      `placeholder expected, got: ${first.join(" | ")}`,
    );
    assert.ok(
      !first.some((l) => l.includes("(no output)")),
      `the empty terminal projection must never flash: ${first.join(" | ")}`,
    );
    await waitForHydration("tc-raced");
    const lines = renderComponent(
      renderResult(
        result,
        { isPartial: true },
        THEME,
        toolContext("tc-raced"),
        runs,
      ),
      80,
    ).filter((l) => l.length > 0);
    assert.ok(
      lines.some((l) => l.startsWith("● subagent(lynx)")),
      `terminal title expected: ${lines.join(" | ")}`,
    );
    assert.ok(
      lines.some((l) => l.includes("the final answer")),
      lines.join(" | "),
    );
  });

  it("falls back to the streamed text when no run exists yet (startup race)", () => {
    const lines = renderComponent(
      renderResult(
        streamed("streamed progress line"),
        { isPartial: true },
        THEME,
        toolContext("tc-unknown"),
        runs,
      ),
      80,
    );
    assert.ok(
      lines.some((l) => l.includes("streamed progress line")),
      lines.join(" | "),
    );
  });

  it("terminal fallback: no run, no sessionPath → delivered text renders", () => {
    const lines = renderComponent(
      renderResult(
        streamed("delivered result text"),
        { isPartial: false },
        THEME,
        toolContext("tc-gone"),
        runs,
      ),
      80,
    );
    assert.ok(
      lines.some((l) => l.includes("delivered result text")),
      lines.join(" | "),
    );
  });

  it("hydrates a restored terminal render from the sub-session file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zoo-card-"));
    const sessionPath = join(dir, "child.jsonl");
    await writeFile(
      sessionPath,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "ses-child",
          timestamp: "2026-08-31T00:00:00.000Z",
          cwd: "/tmp",
        }),
        JSON.stringify({
          type: "message",
          id: "m1",
          parentId: null,
          timestamp: "2026-08-31T00:00:00.000Z",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "reading file" },
              {
                type: "toolCall",
                id: "inner-1",
                name: "read",
                arguments: { file_path: "/tmp/x" },
              },
            ],
            model: "kimi-k2",
            usage: { input: 8, cacheRead: 40, output: 3, totalTokens: 51 },
            timestamp: 1000,
          },
        }),
        JSON.stringify({
          type: "message",
          id: "m2",
          parentId: null,
          timestamp: "2026-08-31T00:00:00.000Z",
          message: {
            role: "toolResult",
            toolCallId: "inner-1",
            toolName: "read",
            content: [{ type: "text", text: "contents" }],
            isError: false,
            timestamp: 1100,
          },
        }),
        JSON.stringify({
          type: "message",
          id: "m3",
          parentId: null,
          timestamp: "2026-08-31T00:00:00.000Z",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "the restored final answer" }],
            model: "kimi-k2",
            usage: { input: 2, cacheRead: 5, output: 1, totalTokens: 8 },
            timestamp: 1200,
          },
        }),
      ].join("\n"),
      "utf-8",
    );

    const context = toolContext("tc-restored", {
      args: { agent: "lynx", description: "查资料" },
    });
    let invalidations = 0;
    context.invalidate = () => {
      invalidations += 1;
    };
    const result = {
      content: [{ type: "text", text: "delivered" }],
      details: { sessionPath },
    };

    const first = renderComponent(
      renderResult(result, { isPartial: false }, THEME, context, runs),
      80,
    );
    assert.ok(
      first.some((l) => l.includes("restoring")),
      `placeholder expected, got: ${first.join(" | ")}`,
    );

    await waitForHydration("tc-restored");
    assert.ok(invalidations >= 1, "hydration must invalidate the card");
    const second = renderComponent(
      renderResult(result, { isPartial: false }, THEME, context, runs),
      80,
    ).filter((l) => l.length > 0);
    assert.ok(
      second.some((l) => l.startsWith("● subagent(lynx)")),
      `terminal title from restored facts expected: ${second.join(" | ")}`,
    );
    assert.ok(
      second.some((l) => l.includes("the restored final answer")),
      second.join(" | "),
    );
    assert.ok(
      second.some((l) => l.includes("⟳ 2 turns · 1 tool · 7 token")),
      `restored counters (turns/tools/context length) expected: ${second.join(
        " | ",
      )}`,
    );
    assert.equal(
      runs.get("tc-restored"),
      undefined,
      "hydration must not register the restored run into the registry",
    );
  });

  it("restored outcome=aborted colors the status square with the muted hue", async () => {
    const sessionPath = await writeSessionFile({
      role: "assistant",
      content: [{ type: "text", text: "interrupted answer" }],
      model: "kimi-k2",
      usage: { input: 2, output: 1, totalTokens: 3 },
      timestamp: 1000,
    });
    const context = toolContext("tc-outcome-aborted", {
      args: { agent: "lynx", description: "interrupted task" },
    });
    const result = {
      content: [{ type: "text", text: "delivered" }],
      details: { sessionPath, outcome: "aborted" },
    };
    renderComponent(
      renderResult(result, { isPartial: false }, THEME, context, runs),
      80,
    );
    await waitForHydration("tc-outcome-aborted");
    const raw = (
      renderResult(
        result,
        { isPartial: false },
        THEME,
        context,
        runs,
      ) as Renderable
    ).render(80);
    const title = raw.find((l) => l.includes("subagent(lynx)"));
    assert.ok(title !== undefined, `title expected: ${raw.join(" | ")}`);
    assert.ok(
      title.includes(`<${hueToPiColor("muted")}>■</${hueToPiColor("muted")}>`),
      `the restored aborted run's square must carry the muted hue: ${title}`,
    );
  });

  it("restored result without outcome falls back to the isError binary", async () => {
    const sessionPath = await writeSessionFile({
      role: "assistant",
      content: [{ type: "text", text: "legacy answer" }],
      model: "kimi-k2",
      usage: { input: 2, output: 1, totalTokens: 3 },
      timestamp: 1000,
    });
    const context = toolContext("tc-legacy", {
      args: { agent: "beaver", description: "legacy task" },
    });
    const result = {
      content: [{ type: "text", text: "delivered" }],
      details: { sessionPath },
    };
    renderComponent(
      renderResult(result, { isPartial: false }, THEME, context, runs),
      80,
    );
    await waitForHydration("tc-legacy");
    const raw = (
      renderResult(
        result,
        { isPartial: false },
        THEME,
        context,
        runs,
      ) as Renderable
    ).render(80);
    const title = raw.find((l) => l.includes("subagent(beaver)"));
    assert.ok(title !== undefined, `title expected: ${raw.join(" | ")}`);
    assert.ok(
      title.includes(
        `<${hueToPiColor("success")}>●</${hueToPiColor("success")}>`,
      ),
      `the legacy non-failed restore must keep the done dot: ${title}`,
    );
  });
});
