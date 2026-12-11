import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import type {
  TuiMouseEvent,
  TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { factsFromContextMessages } from "../../../../../src/adapters/pi/hydrate.js";
import {
  computeViewportRows,
  createTranscriptOverlay,
  openTranscriptOverlay,
  stripControlSequences,
  TRANSCRIPT_UNAVAILABLE_NOTICE,
  TRANSCRIPT_VIEWPORT_FALLBACK,
  type TranscriptOverlayDeps,
} from "../../../../../src/adapters/pi/tui/transcript.js";
import {
  createRunLog,
  type MessagePart,
  type RunLog,
} from "../../../../../src/core/subagent/run-log.js";
import { makeTheme, stubTui } from "../../../../testkits/theme.js";

initTheme();

function text(t: string): MessagePart {
  return { type: "text", text: t };
}

function thinking(t: string): MessagePart {
  return { type: "thinking", thinking: t };
}

const SGR_SEQUENCE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

function plain(line: string): string {
  return line.replace(SGR_SEQUENCE, "");
}

function styles(line: string): string {
  return (line.match(SGR_SEQUENCE) ?? []).join("");
}

const THEME = makeTheme();

const TUI = {
  ...stubTui(),
  terminal: { rows: 40 },
};

interface OverlayComponent {
  render(width: number): string[];
  handleInput(data: string): void;
  handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  dispose(): void;
  invalidate(): void;
  scrollView: { scrollTop: number; viewportHeight: number };
}

function overlay(
  overrides: Partial<TranscriptOverlayDeps> = {},
  log?: RunLog,
): { component: OverlayComponent; log: RunLog; closed: () => number } {
  const runLog = log ?? createRunLog();
  let closes = 0;
  const deps: TranscriptOverlayDeps = {
    title: "beaver · 实现任务",
    log: runLog,
    tui: TUI,
    theme: THEME,
    done: () => {
      closes += 1;
    },
    ...overrides,
  };
  const component = createTranscriptOverlay(
    deps,
  ) as unknown as OverlayComponent;
  return {
    component,
    log: runLog,
    closed: () => closes,
  };
}

function render(component: OverlayComponent, width: number): string[] {
  return component.render(width);
}

function press(component: OverlayComponent, data: string): void {
  component.handleInput(data);
}

function key(body: string): string {
  return String.fromCharCode(27) + body;
}

function wheelEvent(wheelDelta: number): TuiMouseEvent {
  return {
    type: "wheel",
    button: "none",
    x: 0,
    y: 0,
    screenX: 0,
    screenY: 0,
    width: 60,
    height: 40,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta,
  };
}

function mouseEvent(
  type: TuiMouseEvent["type"],
  button: TuiMouseEvent["button"],
): TuiMouseEvent {
  return {
    type,
    button,
    x: 0,
    y: 0,
    screenX: 0,
    screenY: 0,
    width: 60,
    height: 40,
    shift: false,
    alt: false,
    ctrl: false,
  };
}

describe("computeViewportRows", () => {
  it("derives the body budget from the terminal rows (chrome excluded)", () => {
    assert.equal(computeViewportRows(30), 28);
    assert.equal(computeViewportRows(40), 38);
  });

  it("floors at the minimum usable viewport", () => {
    assert.equal(computeViewportRows(2), 3);
    assert.equal(computeViewportRows(5), 3);
    assert.equal(computeViewportRows(10), 8);
  });

  it("falls back when the row count is unknown", () => {
    assert.equal(computeViewportRows(undefined), TRANSCRIPT_VIEWPORT_FALLBACK);
    assert.equal(computeViewportRows(0), TRANSCRIPT_VIEWPORT_FALLBACK);
    assert.equal(computeViewportRows(-3), TRANSCRIPT_VIEWPORT_FALLBACK);
  });

  it("uses the fallback constant as the unknown-height budget", () => {
    assert.equal(TRANSCRIPT_VIEWPORT_FALLBACK, 12);
  });
});

describe("createTranscriptOverlay — render", () => {
  it("renders the title line and the close hint", () => {
    const { component } = overlay();
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("beaver")),
      lines.join("\n"),
    );
    assert.ok(
      lines.some((l) => l.includes("esc/q close")),
      lines.join("\n"),
    );
  });

  it("colors the title line through borderColorize when supplied", () => {
    const { component } = overlay({
      borderColorize: (text) => `[tc]${text}[/tc]`,
    });
    const lines = render(component, 60);
    const title = lines[0];
    assert.ok(title.includes("[tc]"), title);
    assert.ok(
      !lines.some((l) => l.includes("<border>")),
      "the colorizer replaces the border-colored title",
    );
  });

  it("colorizes the default title with the theme border color", () => {
    const { component } = overlay();
    const lines = render(component, 60);
    assert.ok(lines[0].includes("<border>"), lines[0]);
  });

  it("covers the full screen: every line padded to the render width", () => {
    const { component } = overlay({ title: "t" });
    const lines = render(component, 70);
    assert.ok(lines.length > 0);
    for (const line of lines) {
      const visible = line.replace(/<\/?[a-z]+>/g, "");
      assert.ok(
        visible.length >= 70 || line.trim().length > 0,
        `line must span the width: ${JSON.stringify(line)}`,
      );
    }
  });

  it("renders exactly the terminal height (chrome + viewport rows)", () => {
    const { component } = overlay({ title: "t" });
    const lines = render(component, 70);
    assert.equal(lines.length, 40);
  });

  it("renders an empty transcript line when the log has no facts", () => {
    const { component } = overlay();
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("(empty transcript)")),
      lines.join("\n"),
    );
  });

  it("renders a supplied emptyNotice in place of the empty-transcript line", () => {
    const { component } = overlay({
      emptyNotice: TRANSCRIPT_UNAVAILABLE_NOTICE,
    });
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes(TRANSCRIPT_UNAVAILABLE_NOTICE)),
      lines.join(" | "),
    );
    assert.ok(
      !lines.some((l) => l.includes("(empty transcript)")),
      lines.join(" | "),
    );
  });

  it("drops the notice as soon as a fact projects", () => {
    const { component, log } = overlay({
      emptyNotice: TRANSCRIPT_UNAVAILABLE_NOTICE,
    });
    log.appendMessage([{ type: "text", text: "late fact" }]);
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("late fact")),
      lines.join(" | "),
    );
    assert.ok(
      !lines.some((l) => l.includes(TRANSCRIPT_UNAVAILABLE_NOTICE)),
      lines.join(" | "),
    );
  });

  it("projects message_end facts through pi's native assistant component", () => {
    const log = createRunLog();
    log.appendMessage([{ type: "text", text: "hello world" }]);
    const { component } = overlay({}, log);
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("hello world")),
      lines.join("\n"),
    );
  });

  it("projects the delegation prompt as the first body component", () => {
    const log = createRunLog();
    log.appendUserMessage("SUMMARY: fix the bug", 1);
    log.appendMessage([{ type: "text", text: "the answer" }], undefined, 2);
    const { component } = overlay({}, log);
    const lines = render(component, 60);
    const promptAt = lines.findIndex((l) => l.includes("fix the bug"));
    const answerAt = lines.findIndex((l) => l.includes("the answer"));
    assert.ok(promptAt >= 0, `the prompt must render: ${lines.join(" | ")}`);
    assert.ok(answerAt >= 0, "the assistant message still renders");
    assert.ok(
      promptAt < answerAt,
      `the prompt must head the transcript (prompt row ${promptAt}, answer row ${answerAt}): ${lines.join(" | ")}`,
    );
  });

  it("renders nothing for a blank user-message fact", () => {
    const log = createRunLog();
    log.appendUserMessage("   ", 1);
    const { component } = overlay({}, log);
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("(empty transcript)")),
      `a blank instruction must not produce an empty box: ${lines.join(" | ")}`,
    );
  });

  it("projects a hydrated log identically to the live log it mirrors", () => {
    const prompt = "SUMMARY: do the work\n\nACCEPTANCE: it passes";
    const live = createRunLog();
    live.appendUserMessage(prompt, 1);
    live.appendMessage([{ type: "text", text: "working" }], undefined, 2);
    live.appendMessage([{ type: "text", text: "listing" }], undefined, 3);
    live.appendToolStart("bash", { command: "ls" }, 3, "c1");
    live.appendToolEnd(
      "bash",
      [{ type: "text", text: "a.txt" }],
      false,
      4,
      "c1",
    );

    const hydrated = createRunLog();
    for (const fact of factsFromContextMessages([
      { role: "user", content: prompt, timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "text", text: "working" }],
        timestamp: 2,
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "listing" },
          {
            type: "toolCall",
            id: "c1",
            name: "bash",
            arguments: { command: "ls" },
          },
        ],
        timestamp: 3,
      },
      {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "bash",
        content: [{ type: "text", text: "a.txt" }],
        isError: false,
        timestamp: 4,
      },
    ])) {
      hydrated.append(fact);
    }

    assert.deepEqual(
      hydrated.facts().map((fact) => fact.type),
      live.facts().map((fact) => fact.type),
      "the hydrated stream must carry the same fact kinds in the same order",
    );

    const liveLines = render(overlay({}, live).component, 70);
    const hydratedLines = render(overlay({}, hydrated).component, 70);
    assert.ok(
      liveLines.some((l) => l.includes("do the work")),
      `live must show the prompt: ${liveLines.join(" | ")}`,
    );
    assert.ok(
      hydratedLines.some((l) => l.includes("do the work")),
      `hydrated must show the prompt: ${hydratedLines.join(" | ")}`,
    );
    assert.deepEqual(
      hydratedLines,
      liveLines,
      "a hydrated run must render identically to the live run it mirrors",
    );
  });
});

describe("createTranscriptOverlay — tool projection", () => {
  it("renders a paired tool_start/tool_end through pi's native component", () => {
    const log = createRunLog();
    log.appendToolStart("bash", { command: "npm test" }, 1, "c1");
    log.appendToolEnd(
      "bash",
      [{ type: "text", text: "all tests pass" }],
      false,
      2,
      "c1",
    );
    const { component } = overlay({}, log);
    const lines = render(component, 100);
    assert.ok(
      lines.some((l) => l.includes("bash")),
      lines.join(" | "),
    );
    assert.ok(
      lines.some((l) => l.includes("all tests pass")),
      lines.join(" | "),
    );
    assert.ok(!lines.some((l) => l.includes("→ bash")), lines.join(" | "));
  });

  it("renders a tool_start without its end as running", () => {
    const log = createRunLog();
    log.appendToolStart("bash", { command: "sleep 30" }, 1, "c1");
    const { component } = overlay({}, log);
    const lines = render(component, 100);
    assert.ok(
      lines.some((l) => l.includes("bash")),
      `the running call card must render: ${lines.join(" | ")}`,
    );
  });

  it("feeds a late tool_end into the mounted running component", () => {
    const log = createRunLog();
    log.appendToolStart("bash", { command: "echo hi" }, 1, "c1");
    const { component } = overlay({}, log);
    let lines = render(component, 100);
    assert.ok(!lines.some((l) => l.includes("hi output")), lines.join(" | "));
    log.appendToolEnd(
      "bash",
      [{ type: "text", text: "hi output" }],
      false,
      2,
      "c1",
    );
    lines = render(component, 100);
    assert.ok(
      lines.some((l) => l.includes("hi output")),
      `the result must fold into the native component: ${lines.join(" | ")}`,
    );
  });

  it("adopts the native component for a tool without a built-in renderer", () => {
    const log = createRunLog();
    log.appendToolStart("made_up_tool", { knob: "up" }, 1, "c1");
    const { component } = overlay({}, log);
    const lines = render(component, 100);
    assert.ok(
      lines.some((l) => l.includes("made_up_tool")),
      `generic call card expected: ${lines.join(" | ")}`,
    );
    assert.ok(
      !lines.some((l) => l.includes("→ made_up_tool")),
      `structured fallback must not render: ${lines.join(" | ")}`,
    );
  });

  it("feeds an unknown tool's result into its mounted component", () => {
    const log = createRunLog();
    log.appendToolStart("made_up_tool", { knob: "up" }, 1, "c1");
    log.appendToolEnd(
      "made_up_tool",
      [{ type: "text", text: "generic result" }],
      false,
      2,
      "c1",
    );
    const { component } = overlay({}, log);
    const lines = render(component, 100);
    const call = lines.findIndex((l) => l.includes("made_up_tool"));
    const result = lines.findIndex((l) => l.includes("generic result"));
    assert.ok(call >= 0, lines.join(" | "));
    assert.ok(
      result > call,
      `result must follow the call: ${lines.join(" | ")}`,
    );
  });
  it("falls back to the structured block when the native component cannot be built", () => {
    const log = createRunLog();
    log.appendToolStart("bash", { command: "npm test" }, 1, "c1");
    log.appendToolEnd(
      "bash",
      [{ type: "text", text: "fallback result" }],
      false,
      2,
      "c1",
    );
    const { component } = overlay({ buildToolComponent: () => undefined }, log);
    const lines = render(component, 100).map(plain);
    const call = lines.findIndex((l) => l.includes("→ bash"));
    assert.ok(call >= 0, `fallback call line expected: ${lines.join(" | ")}`);
    assert.ok(
      lines.some((l) => l.includes("npm test")),
      `the JSON args block must render: ${lines.join(" | ")}`,
    );
    const result = lines.findIndex((l) => l.includes("fallback result"));
    assert.ok(
      result > call,
      `the result must follow the fallback block: ${lines.join(" | ")}`,
    );
  });

  it("renders an orphan tool_end (no start) as verbatim result text", () => {
    const log = createRunLog();
    log.appendToolEnd(
      "bash",
      [{ type: "text", text: "orphan-out" }],
      false,
      1000,
      "never-started",
    );
    const { component } = overlay({}, log);
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("orphan-out")),
      lines.join("\n"),
    );
    assert.ok(!lines.some((l) => l.includes("→")), lines.join("\n"));
  });

  it("skips an orphan tool_end whose result carries no text", () => {
    const log = createRunLog();
    log.appendToolEnd("bash", [], false, 1000, "gone");
    const { component } = overlay({}, log);
    const lines = render(component, 60);
    assert.ok(
      lines.every((l) => !l.includes("bash")),
      lines.join("\n"),
    );
  });

  it("pairs id-less facts by tool name in FIFO order", () => {
    const log = createRunLog();
    log.appendToolStart("made_up_tool", { n: 1 }, 1000);
    log.appendToolStart("made_up_tool", { n: 2 }, 1001);
    log.appendToolEnd(
      "made_up_tool",
      [{ type: "text", text: "first-out" }],
      false,
      1002,
    );
    log.appendToolEnd(
      "made_up_tool",
      [{ type: "text", text: "second-out" }],
      false,
      1003,
    );
    const { component } = overlay({}, log);
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("first-out")),
      lines.join("\n"),
    );
    assert.ok(
      lines.some((l) => l.includes("second-out")),
      lines.join("\n"),
    );
    const arrowLines = lines.filter((l) => l.includes("made_up_tool"));
    assert.equal(arrowLines.length, 2, "both starts render, no duplicates");
  });

  it("renders an orphan tool_end without its terminal control sequences", () => {
    const log = createRunLog();
    log.appendToolEnd(
      "bash",
      [
        {
          type: "text",
          text: "\u001b]0;evil-title\u0007BEFORE\u001b[31mRED\u001b[0m\u0007AFTER\nsecond line",
        },
      ],
      false,
      1000,
      "orphan-control",
    );
    const { component } = overlay({}, log);
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("BEFORERED")),
      `visible text must survive stripped: ${JSON.stringify(lines.join(" | "))}`,
    );
    assert.ok(
      lines.some((l) => l.includes("AFTER")),
      lines.join(" | "),
    );
    assert.ok(
      lines.some((l) => l.includes("second line")),
      "the newline must still split the lines",
    );
    assert.ok(
      !lines.some((l) => l.includes("\u001b") || l.includes("\u0007")),
      `no control byte may reach the render: ${JSON.stringify(lines.join(" | "))}`,
    );
    assert.ok(
      !lines.some((l) => l.includes("evil-title")),
      "the OSC payload must be dropped with the sequence",
    );
  });
});

describe("stripControlSequences", () => {
  it("leaves a plain string untouched", () => {
    const plain = "total 8\ndrwxr-xr-x 2 root root 4096 Aug  1 12:00 .\n";
    assert.equal(stripControlSequences(plain), plain);
  });

  it("drops CSI sequences and keeps their payload-free text", () => {
    assert.equal(
      stripControlSequences("\u001b[1;31merror\u001b[0m: gone"),
      "error: gone",
    );
  });

  it("drops OSC and APC sequences including their hyperlinks", () => {
    assert.equal(
      stripControlSequences(
        "\u001b]8;;https://example.com\u0007link\u001b]8;;\u0007",
      ),
      "link",
    );
    assert.equal(
      stripControlSequences("\u001b]0;window title\u0007body"),
      "body",
    );
    assert.equal(stripControlSequences("\u001b_foo\u001b\\body"), "body");
  });

  it("keeps tab and newline while dropping the other control bytes", () => {
    assert.equal(
      stripControlSequences("a\u0000b\u0007c\u0008d\u000be\u001bf\u008dg"),
      "abcdefg",
    );
    assert.equal(stripControlSequences("x\ty\nz"), "x\ty\nz");
    assert.equal(stripControlSequences("line1\r\nline2"), "line1\nline2");
  });

  it("drops a lone escape byte that opens no sequence", () => {
    assert.equal(stripControlSequences("esc\u001balone"), "escalone");
  });

  it("keeps wide characters and other non-ASCII text", () => {
    assert.equal(stripControlSequences("中文 ✓ ‑"), "中文 ✓ ‑");
  });
});

describe("createTranscriptOverlay — scrolling", () => {
  function longLog(): RunLog {
    const log = createRunLog();
    for (let i = 0; i < 100; i++) {
      log.appendMessage([{ type: "text", text: `row-${String(i)}` }]);
    }
    return log;
  }

  it("opens at the bottom of the transcript", () => {
    const { component } = overlay({}, longLog());
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("row-99")),
      `the tail must be on screen at open: ${lines.join(" | ")}`,
    );
    assert.ok(
      !lines.some((l) => l.includes("row-0")),
      "the head must be off-screen at open",
    );
  });

  it("scrolls up with the arrow key (k works too)", () => {
    const { component } = overlay({}, longLog());
    let lines = render(component, 60);
    assert.ok(lines.some((l) => l.includes("row-99")));
    press(component, key("[A"));
    press(component, key("[A"));
    lines = render(component, 60);
    assert.ok(
      !lines.some((l) => l.includes("row-99")),
      "row-99 scrolled off the bottom",
    );
    press(component, "k");
    lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("row-96")),
      lines.join(" | "),
    );
  });

  it("scrolling back down to the tail re-pins the view (j works too)", () => {
    const log = longLog();
    const { component } = overlay({}, log);
    render(component, 60);
    press(component, key("[A"));
    press(component, key("[A"));
    press(component, key("[B"));
    press(component, "j");
    log.appendMessage([{ type: "text", text: "fresh tail" }]);
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("fresh tail")),
      lines.join(" | "),
    );
  });

  it("clamps at the tail (no over-scroll past the last line)", () => {
    const { component } = overlay({}, longLog());
    render(component, 60);
    const at = component.scrollView.scrollTop;
    press(component, key("[B"));
    press(component, "j");
    assert.equal(component.scrollView.scrollTop, at, "already at the tail");
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("row-99")),
      lines.join(" | "),
    );
  });

  it("jumps to the start / end with Home / End", () => {
    const { component } = overlay({}, longLog());
    render(component, 60);
    press(component, key("[H"));
    let lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("row-0")),
      lines.join(" | "),
    );
    assert.ok(!lines.some((l) => l.includes("row-99")));
    press(component, key("OF"));
    lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("row-99")),
      lines.join(" | "),
    );
  });

  it("page keys step a viewport-minus-overlap page", () => {
    const { component } = overlay({}, longLog());
    render(component, 60);
    press(component, key("[H"));
    render(component, 60);
    press(component, key("[6~"));
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("row-34")),
      `expected row-34 on screen: ${lines.join(" | ")}`,
    );
    press(component, key("[5~"));
    const back = render(component, 60);
    assert.ok(
      back.some((l) => l.includes("row-0")),
      back.join(" | "),
    );
  });

  it("a shrinking body does not silently re-pin a line-anchored view", () => {
    const log = createRunLog();
    for (let i = 0; i < 100; i++) {
      log.appendMessage([{ type: "text", text: `old-${String(i)}` }]);
    }
    const { component } = overlay({}, log);
    render(component, 60);
    const tail = component.scrollView.scrollTop;
    assert.ok(tail > 0, "the transcript must be scrollable");

    const streamed = Array.from(
      { length: 40 },
      (_, i) => `stream-${String(i)}`,
    ).join("\n");
    log.setPartial([text(streamed)]);
    render(component, 60);
    const grown = component.scrollView.scrollTop;
    assert.ok(grown > tail, "a pinned view follows the streaming growth");

    press(component, key("[A"));
    const anchored = component.scrollView.scrollTop;
    assert.equal(anchored, grown - 1);

    log.setPartial([]);
    render(component, 60);
    assert.equal(
      component.scrollView.scrollTop,
      tail,
      "the clamped view sits at the end by geometry",
    );

    const appended = 2 * (grown - tail + 1);
    for (let i = 0; i < appended; i++) {
      log.appendMessage([{ type: "text", text: `late-${String(i)}` }]);
    }
    const lines = render(component, 60);
    assert.equal(
      component.scrollView.scrollTop,
      anchored,
      "the line anchor holds its row instead of following the tail",
    );
    assert.ok(
      !lines.some((l) => l.includes(`late-${String(appended - 1)}`)),
      "the new tail stays off-screen",
    );
  });

  it("a live append while unpinned keeps its offset", () => {
    const log = longLog();
    const { component } = overlay({}, log);
    render(component, 60);
    press(component, key("[H"));
    const before = component.scrollView.scrollTop;
    assert.equal(before, 0);
    log.appendMessage([{ type: "text", text: "appended below" }]);
    assert.equal(
      component.scrollView.scrollTop,
      before,
      "an unpinned view keeps its offset",
    );
    const lines = render(component, 60);
    assert.ok(
      !lines.some((l) => l.includes("appended below")),
      "the new tail is not forced into view",
    );
  });
});

describe("createTranscriptOverlay — live appends", () => {
  it("projects a user_message fact appended after open", () => {
    const { component, log } = overlay();
    log.appendMessage([{ type: "text", text: "first answer" }]);
    log.appendUserMessage("and now add tests", 2);
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("first answer")),
      lines.join(" | "),
    );
    assert.ok(
      lines.some((l) => l.includes("and now add tests")),
      `a live user_message fact must project: ${lines.join(" | ")}`,
    );
  });

  it("projects a fact appended after open", () => {
    const { component, log } = overlay();
    let lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("(empty transcript)")),
      lines.join(" | "),
    );
    log.appendMessage([{ type: "text", text: "arrived live" }]);
    lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("arrived live")),
      lines.join(" | "),
    );
    assert.ok(
      !lines.some((l) => l.includes("(empty transcript)")),
      lines.join(" | "),
    );
  });

  it("survives a repaint that throws mid-projection", () => {
    let repaints = 0;
    const tui = {
      requestRender: () => {
        repaints += 1;
        if (repaints === 1) throw new Error("paint boom");
      },
      terminal: { rows: 40 },
    };
    const { component, log } = overlay({ tui });
    assert.doesNotThrow(() =>
      log.appendMessage([{ type: "text", text: "first fact" }]),
    );
    log.appendMessage([{ type: "text", text: "second fact" }]);
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("first fact")),
      `the throwing append must still project: ${lines.join(" | ")}`,
    );
    assert.ok(
      lines.some((l) => l.includes("second fact")),
      `later appends must keep projecting: ${lines.join(" | ")}`,
    );
  });

  it("mounts a live tool_start as running and folds its end in place", () => {
    const { component, log } = overlay();
    log.appendToolStart("bash", { command: "ls -la" }, 1, "live-1");
    let lines = render(component, 100);
    assert.ok(
      lines.some((l) => l.includes("bash")),
      lines.join(" | "),
    );
    log.appendToolEnd(
      "bash",
      [{ type: "text", text: "total 3" }],
      false,
      2,
      "live-1",
    );
    lines = render(component, 100);
    assert.ok(
      lines.some((l) => l.includes("total 3")),
      lines.join(" | "),
    );
    const cards = lines.filter((l) => l.includes("bash"));
    assert.equal(cards.length, 1, lines.join(" | "));
  });

  it("opens at the bottom and stays pinned as live facts append", () => {
    const log = createRunLog();
    for (let i = 0; i < 100; i++) {
      log.appendMessage([{ type: "text", text: `old-${String(i)}` }]);
    }
    const { component } = overlay({}, log);
    assert.ok(
      render(component, 60).some((l) => l.includes("old-99")),
      "the run tail is on screen at open",
    );
    log.appendMessage([{ type: "text", text: "fresh tail" }]);
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("fresh tail")),
      `a pinned view follows the tail: ${lines.join(" | ")}`,
    );
    assert.ok(!lines.some((l) => l.includes("old-0")), lines.join(" | "));
  });

  it("keeps the pin for facts appended before the first render", () => {
    const log = createRunLog();
    for (let i = 0; i < 100; i++) {
      log.appendMessage([{ type: "text", text: `old-${String(i)}` }]);
    }
    const { component } = overlay({}, log);
    log.appendMessage([{ type: "text", text: "appended before render" }]);
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("appended before render")),
      lines.join(" | "),
    );
  });

  it("keeps an end-glued view glued when a fact appends", () => {
    const log = createRunLog();
    for (let i = 0; i < 100; i++) {
      log.appendMessage([{ type: "text", text: `old-${String(i)}` }]);
    }
    const { component } = overlay({}, log);
    render(component, 60);
    press(component, key("[H"));
    press(component, key("OF"));
    log.appendMessage([{ type: "text", text: "fresh tail" }]);
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("fresh tail")),
      `the end-glued view follows the tail: ${lines.join(" | ")}`,
    );
    assert.ok(!lines.some((l) => l.includes("old-0")), lines.join(" | "));
  });

  it("preserves a mid-scroll offset when a fact appends", () => {
    const log = createRunLog();
    for (let i = 0; i < 100; i++) {
      log.appendMessage([{ type: "text", text: `old-${String(i)}` }]);
    }
    const { component } = overlay({}, log);
    render(component, 60);
    for (let i = 0; i < 5; i++) press(component, key("[A"));
    const before = component.scrollView.scrollTop;
    log.appendMessage([{ type: "text", text: "appended below" }]);
    assert.equal(component.scrollView.scrollTop, before, "offset preserved");
    assert.ok(
      !render(component, 60).some((l) => l.includes("appended below")),
      "the appended tail stays off-screen while unpinned",
    );
  });

  it("carries the ctrl+o expansion across live appends", () => {
    const { component, log } = overlay();
    const first = Array.from(
      { length: 12 },
      (_, i) => `first-${String(i + 1)}`,
    ).join("\n");
    log.appendToolStart("read", { file: "first" }, 1, "t1");
    log.appendToolEnd("read", [{ type: "text", text: first }], false, 2, "t1");
    let lines = render(component, 100).map(plain);
    assert.ok(
      lines.some((l) => l.includes("more lines")),
      `the collapsed card must fold: ${lines.join(" | ")}`,
    );
    assert.ok(
      lines.some((l) => l.includes("first-10")),
      lines.join(" | "),
    );
    assert.ok(
      !lines.some((l) => l.includes("first-11")),
      `the folded tail must be hidden: ${lines.join(" | ")}`,
    );

    press(component, String.fromCharCode(15));
    lines = render(component, 100).map(plain);
    assert.ok(
      lines.some((l) => l.includes("first-11")),
      `expanding must reveal the tail: ${lines.join(" | ")}`,
    );
    assert.ok(
      lines.some((l) => l.includes("first-12")),
      lines.join(" | "),
    );
    assert.ok(
      !lines.some((l) => l.includes("more lines")),
      `the fold hint must be gone when expanded: ${lines.join(" | ")}`,
    );

    const second = Array.from(
      { length: 12 },
      (_, i) => `second-${String(i + 1)}`,
    ).join("\n");
    log.appendToolStart("write", { file: "second" }, 3, "t2");
    log.appendToolEnd(
      "write",
      [{ type: "text", text: second }],
      false,
      4,
      "t2",
    );
    lines = render(component, 100).map(plain);
    assert.ok(
      lines.some((l) => l.includes("write")),
      lines.join(" | "),
    );
    assert.ok(
      lines.some((l) => l.includes("second-11")),
      `the fresh card must inherit the expansion: ${lines.join(" | ")}`,
    );
    assert.ok(
      lines.some((l) => l.includes("second-12")),
      lines.join(" | "),
    );
  });
});

describe("createTranscriptOverlay — mouse wheel + close", () => {
  function wheelLog(): RunLog {
    const log = createRunLog();
    for (let i = 0; i < 100; i++) {
      log.appendMessage([{ type: "text", text: `wheel-row-${String(i)}` }]);
    }
    return log;
  }

  it("steps the viewport by the wheel event's line delta", () => {
    const { component } = overlay({}, wheelLog());
    render(component, 60);
    const tail = component.scrollView.scrollTop;
    assert.ok(tail > 0, "a long transcript must be scrollable");
    assert.deepEqual(component.handleMouse?.(wheelEvent(1)), { handled: true });
    assert.equal(component.scrollView.scrollTop, tail);
    component.handleMouse?.(wheelEvent(-1));
    assert.equal(component.scrollView.scrollTop, tail - 1);
    component.handleMouse?.(wheelEvent(-1));
    assert.equal(component.scrollView.scrollTop, tail - 2);
    component.handleMouse?.(wheelEvent(1));
    assert.equal(component.scrollView.scrollTop, tail - 1);
    component.handleMouse?.(wheelEvent(-3));
    assert.equal(component.scrollView.scrollTop, tail - 4);
    component.handleMouse?.(wheelEvent(3));
    assert.equal(component.scrollView.scrollTop, tail - 1);
  });

  it("ignores non-wheel mouse events and raw mouse input bytes", () => {
    const { component } = overlay({}, wheelLog());
    render(component, 60);
    const tail = component.scrollView.scrollTop;
    assert.ok(tail > 0);
    assert.equal(
      component.handleMouse?.(mouseEvent("press", "left")),
      undefined,
    );
    assert.equal(component.handleMouse?.(wheelEvent(0)), undefined);
    press(component, key("[<65;10;5M"));
    assert.equal(component.scrollView.scrollTop, tail);
  });

  it("esc closes through the done callback and drops the subscription", () => {
    const { component, log, closed } = overlay();
    press(component, key(""));
    assert.equal(closed(), 1);
    log.appendMessage([{ type: "text", text: "after close" }]);
    const lines = render(component, 60);
    assert.ok(!lines.some((l) => l.includes("after close")), lines.join(" | "));
  });

  it("q closes as well; dispose is idempotent after close", () => {
    const { component, closed } = overlay();
    press(component, "q");
    assert.equal(closed(), 1);
    component.dispose();
    assert.equal(closed(), 1, "dispose never calls done again");
  });

  it("dispose without close still drops the subscription", () => {
    const { component, log } = overlay();
    component.dispose();
    log.appendMessage([{ type: "text", text: "post dispose" }]);
    const lines = render(component, 60);
    assert.ok(
      !lines.some((l) => l.includes("post dispose")),
      lines.join(" | "),
    );
  });
});

describe("openTranscriptOverlay", () => {
  it("opens the overlay through the openOverlay surface", () => {
    const log = createRunLog();
    log.appendMessage([{ type: "text", text: "wired" }]);
    let received: unknown;
    const opened = openTranscriptOverlay({
      log,
      title: "lynx · 检索",
      openOverlay: (factory) => {
        received = factory;
      },
    });
    assert.equal(opened, true);
    assert.equal(typeof received, "function");
    const component = (
      received as (
        tui: unknown,
        theme: unknown,
        kb: unknown,
        done: (r: undefined) => void,
      ) => { render(width: number): string[] }
    )(TUI, THEME, undefined, () => {});
    const lines = component.render(60);
    assert.ok(
      lines.some((l) => l.includes("lynx")),
      lines.join(" | "),
    );
    assert.ok(
      lines.some((l) => l.includes("wired")),
      lines.join(" | "),
    );
  });

  it("forwards emptyNotice to the opened component", () => {
    let received: unknown;
    const opened = openTranscriptOverlay({
      log: createRunLog(),
      title: "t",
      emptyNotice: TRANSCRIPT_UNAVAILABLE_NOTICE,
      openOverlay: (factory) => {
        received = factory;
      },
    });
    assert.equal(opened, true);
    const component = (
      received as (
        tui: unknown,
        theme: unknown,
        kb: unknown,
        done: (r: undefined) => void,
      ) => { render(width: number): string[] }
    )(TUI, THEME, undefined, () => {});
    const lines = component.render(60);
    assert.ok(
      lines.some((l) => l.includes(TRANSCRIPT_UNAVAILABLE_NOTICE)),
      lines.join(" | "),
    );
  });

  it("returns false when the log is absent", () => {
    assert.equal(
      openTranscriptOverlay({
        log: undefined,
        title: "t",
        openOverlay: () => undefined,
      }),
      false,
    );
  });

  it("returns false when the host exposes no overlay surface", () => {
    assert.equal(
      openTranscriptOverlay({ log: createRunLog(), title: "t" }),
      false,
    );
    assert.equal(
      openTranscriptOverlay({
        log: createRunLog(),
        title: "t",
        openOverlay: undefined,
      }),
      false,
    );
  });
});

describe("createTranscriptOverlay — streaming partials", () => {
  const hits = (lines: string[], needle: string): number =>
    lines.filter((l) => l.includes(needle)).length;

  it("renders a streamed partial as the trailing message, updated in place", () => {
    const { component, log } = overlay();
    log.setPartial([text("alpha")]);
    let lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("alpha")),
      `a partial must stream live: ${lines.join(" | ")}`,
    );
    assert.ok(
      !lines.some((l) => l.includes("(empty transcript)")),
      "the live text replaces the empty-log notice",
    );
    log.setPartial([text("alpha beta")]);
    lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("alpha beta")),
      lines.join(" | "),
    );
    assert.equal(
      hits(lines, "alpha"),
      1,
      `the surface updates in place, never mounts a second copy: ${lines.join(" | ")}`,
    );
  });

  it("replaces the streaming surface with the finalized component on message_end", () => {
    const { component, log } = overlay();
    log.setPartial([text("alpha beta")]);
    render(component, 60);
    log.appendMessage([{ type: "text", text: "alpha beta" }], undefined, 5);
    const lines = render(component, 60);
    assert.equal(
      hits(lines, "alpha"),
      1,
      `the live surface must not outlive the fact: ${lines.join(" | ")}`,
    );
    assert.deepEqual(log.partial(), []);
  });

  it("streams thinking with the styling the finalized fact gets", () => {
    const { component, log } = overlay();
    log.setPartial([thinking("pondering")]);
    const streamed = render(component, 60).find((l) =>
      plain(l).includes("pondering"),
    );
    assert.ok(streamed !== undefined, "the thinking stream must be visible");
    const thinkingStyle = styles(streamed);
    assert.notEqual(thinkingStyle, "", "thinking must not print bare");

    const textLog = createRunLog();
    textLog.setPartial([text("pondering")]);
    const textLine = overlay({}, textLog)
      .component.render(60)
      .find((l) => plain(l).includes("pondering"));
    assert.notEqual(
      styles(textLine as string),
      thinkingStyle,
      "a thinking part must not render as assistant text",
    );
    const factLog = createRunLog();
    factLog.appendMessage([thinking("pondering")], undefined, 1);
    const factLine = overlay({}, factLog)
      .component.render(60)
      .find((l) => plain(l).includes("pondering"));
    assert.equal(
      thinkingStyle,
      styles(factLine as string),
      "the streamed thinking and the finalized thinking read identically",
    );
  });

  it("streams mixed text and thinking in order", () => {
    const { component, log } = overlay();
    log.setPartial([thinking("first the reasoning"), text("then the answer")]);
    const lines = render(component, 60);
    const body = lines.map(plain).join("\n");
    assert.ok(body.includes("first the reasoning"), body);
    assert.ok(body.includes("then the answer"), body);
    assert.ok(
      body.indexOf("first the reasoning") < body.indexOf("then the answer"),
      "the interleaving order of the parts survives to the render",
    );
  });

  it("replaces the streaming thinking surface on message_end", () => {
    const { component, log } = overlay();
    log.setPartial([thinking("pondering")]);
    render(component, 60);
    log.appendMessage([thinking("pondering")], undefined, 5);
    const lines = render(component, 60);
    assert.equal(
      lines.filter((l) => plain(l).includes("pondering")).length,
      1,
      `the live surface must not outlive the fact: ${lines.map(plain).join(" | ")}`,
    );
    assert.deepEqual(log.partial(), []);
  });

  it("replaces the streaming surface when any other fact finalizes the tail", () => {
    const { component, log } = overlay();
    log.setPartial([text("let me run")]);
    render(component, 60);
    log.appendToolStart("bash", { command: "ls" }, 6, "t1");
    const lines = render(component, 60);
    assert.equal(hits(lines, "let me run"), 0, lines.join(" | "));
    assert.ok(
      lines.some((l) => l.includes("bash")),
      lines.join(" | "),
    );
  });

  it("mounts a partial that is already streaming when the overlay opens", () => {
    const log = createRunLog();
    log.appendMessage([{ type: "text", text: "earlier answer" }], undefined, 1);
    log.setPartial([text("working on it")]);
    const { component } = overlay({}, log);
    const lines = render(component, 60);
    assert.ok(
      lines.some((l) => l.includes("earlier answer")),
      lines.join(" | "),
    );
    assert.ok(
      lines.some((l) => l.includes("working on it")),
      lines.join(" | "),
    );
  });

  it("drops the streaming surface when the partial is retired", () => {
    const { component, log } = overlay();
    log.setPartial([text("half a thought")]);
    render(component, 60);
    log.setPartial([]);
    const lines = render(component, 60);
    assert.equal(hits(lines, "half a thought"), 0, lines.join(" | "));
    assert.ok(
      lines.some((l) => l.includes("(empty transcript)")),
      "the body returns to the empty-log state",
    );
  });

  it("takes exactly one subscription and no fact-only shortcut", () => {
    const log = createRunLog();
    const called: string[] = [];
    let subscriptions = 0;
    const spy = new Proxy(log, {
      get(target, prop) {
        const value = Reflect.get(target, prop) as unknown;
        if (prop === "subscribe") {
          return (listener: Parameters<RunLog["subscribe"]>[0]) => {
            subscriptions += 1;
            return target.subscribe(listener);
          };
        }
        if (typeof value === "function" && typeof prop === "string") {
          called.push(prop);
          return value.bind(target);
        }
        return value;
      },
    });
    const { component } = overlay({}, spy);
    log.setPartial([text("streaming")]);
    log.appendMessage([{ type: "text", text: "streaming" }], undefined, 1);
    assert.equal(
      subscriptions,
      1,
      "the overlay subscribes to the stream exactly once",
    );
    assert.deepEqual(
      called.filter((name) => name === "onFact"),
      [],
      `the stream subscription must be the only wiring: ${called.join(", ")}`,
    );
    const lines = render(component, 60);
    assert.equal(
      hits(lines, "streaming"),
      1,
      "the one subscription drives both the retirement and the fact",
    );
  });

  it("keeps the view pinned across the retire-and-fact events", () => {
    const log = createRunLog();
    for (let i = 0; i < 40; i++) {
      log.appendMessage(
        [{ type: "text", text: `fact-${String(i)}` }],
        undefined,
        i,
      );
    }
    const { component } = overlay({}, log);
    render(component, 60);
    log.setPartial([text("a streamed answer\nwith a second line")]);
    render(component, 60);
    log.appendMessage(
      [{ type: "text", text: "a streamed answer\nwith a second line" }],
      undefined,
      100,
    );
    const lines = render(component, 60);
    assert.equal(hits(lines, "a streamed answer"), 1, lines.join(" | "));
    assert.ok(
      lines.some((l) => l.includes("with a second line")),
      `the pinned view shows the new tail: ${lines.join(" | ")}`,
    );
  });

  it("keeps the tail pinned while the partial grows", () => {
    const log = createRunLog();
    for (let i = 0; i < 100; i++) {
      log.appendMessage(
        [{ type: "text", text: `old-${String(i)}` }],
        undefined,
        i,
      );
    }
    const { component } = overlay({}, log);
    assert.ok(
      render(component, 60).some((l) => l.includes("old-99")),
      "opens at the tail",
    );
    log.setPartial([text("streaming tail")]);
    assert.ok(
      render(component, 60).some((l) => l.includes("streaming tail")),
      "a pinned view follows the streaming text",
    );
    const pinned = component.scrollView.scrollTop;
    log.setPartial([text("streaming tail\nand more lines below it")]);
    assert.ok(
      component.scrollView.scrollTop >= pinned,
      "growing content keeps the view at the tail",
    );
    assert.ok(
      !render(component, 60).some((l) => l.includes("old-0")),
      "the head stays scrolled off",
    );
  });

  it("leaves an unpinned view undisturbed while streaming", () => {
    const log = createRunLog();
    for (let i = 0; i < 100; i++) {
      log.appendMessage(
        [{ type: "text", text: `old-${String(i)}` }],
        undefined,
        i,
      );
    }
    const { component } = overlay({}, log);
    render(component, 60);
    press(component, key("[H"));
    const before = component.scrollView.scrollTop;
    assert.equal(before, 0);
    log.setPartial([text("streaming below")]);
    assert.equal(
      component.scrollView.scrollTop,
      before,
      "streaming must not drag an unread view to the tail",
    );
    assert.ok(
      !render(component, 60).some((l) => l.includes("streaming below")),
      "the streamed tail stays off-screen while unpinned",
    );
  });

  it("stops rendering partials once disposed", () => {
    const { component, log } = overlay();
    log.setPartial([text("first delta")]);
    render(component, 60);
    component.dispose();
    assert.doesNotThrow(() => log.setPartial([text("second delta")]));
    assert.equal(
      hits(render(component, 60), "second delta"),
      0,
      "the single stream subscription is dropped on dispose",
    );
  });
});
