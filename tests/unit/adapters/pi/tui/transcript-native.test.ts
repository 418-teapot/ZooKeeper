import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  createTranscriptOverlay,
  type TranscriptThemeLike,
} from "../../../../../src/adapters/pi/tui/transcript.js";
import { createRunLog } from "../../../../../src/core/subagent/run-log.js";
import { colorTag, makeTheme, stubTui } from "../../../../testkits/theme.js";

initTheme();

const THEME: TranscriptThemeLike = makeTheme({
  fg: colorTag,
  bold: (text) => `<b>${text}</b>`,
  italic: (text) => `<i>${text}</i>`,
  underline: (text) => `<u>${text}</u>`,
  strikethrough: (text) => `<s>${text}</s>`,
});

const TUI = {
  ...stubTui(),
  terminal: { rows: 40 },
};

function renderComponent(component: unknown, width: number): string[] {
  return (component as { render(width: number): string[] }).render(width);
}

function sendInput(component: unknown, data: string): void {
  (component as { handleInput(data: string): void }).handleInput(data);
}

function stripAnsi(line: string): string {
  const ansi = new RegExp(`${esc("1b")}\\[[0-9;]*m`, "g");
  const osc = new RegExp(
    `${esc("1b")}\\][^${esc("07")}${esc("1b")}]*(?:${esc("07")}|${esc("1b")}\\\\)`,
    "g",
  );
  return line.replace(ansi, "").replace(osc, "");
}

function esc(hex: string): string {
  return String.fromCharCode(parseInt(hex, 16));
}

function bashLog() {
  const log = createRunLog();
  log.appendToolStart("bash", { command: "npm test" }, 1, "c1");
  log.appendToolEnd(
    "bash",
    [
      {
        type: "text",
        text: "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\nline11\nline12",
      },
    ],
    false,
    2,
    "c1",
  );
  return log;
}

function bashOverlay(): unknown {
  return createTranscriptOverlay({
    title: "beaver · 实现任务",
    log: bashLog(),
    tui: TUI,
    theme: THEME,
    done: () => {},
  });
}

describe("createTranscriptOverlay — native tool rendering (theme initialized)", () => {
  it("renders a paired tool_start + tool_end through pi's native component", () => {
    const component = bashOverlay();
    const lines = renderComponent(component, 100).map(stripAnsi);

    assert.ok(
      lines.some((l) => l.includes("bash")),
      `native call card expected: ${lines.join(" | ")}`,
    );
    assert.ok(
      lines.some((l) => l.includes("line1")),
      `result head must render: ${lines.join(" | ")}`,
    );
    assert.ok(
      lines.some((l) => l.includes("line10")),
      `result head must render: ${lines.join(" | ")}`,
    );
    assert.ok(
      !lines.some((l) => l.includes("→ bash")),
      `structured fallback must not render: ${lines.join(" | ")}`,
    );
  });

  it("toggles every native tool component with ctrl+o (expand → collapse)", () => {
    const component = bashOverlay();
    let lines = renderComponent(component, 100).map(stripAnsi);

    assert.ok(
      lines.some((l) => l.includes("more lines")),
      `collapsed fold hint expected: ${lines.join(" | ")}`,
    );
    assert.ok(
      lines.some((l) => l.includes("line10")),
      lines.join(" | "),
    );
    assert.ok(
      !lines.some((l) => l.includes("line11")),
      `folded tail must be hidden: ${lines.join(" | ")}`,
    );

    sendInput(component, "\u000f");
    lines = renderComponent(component, 100).map(stripAnsi);
    assert.ok(
      lines.some((l) => l.includes("line11")),
      `expanded must show the tail: ${lines.join(" | ")}`,
    );
    assert.ok(
      lines.some((l) => l.includes("line12")),
      lines.join(" | "),
    );
    assert.ok(
      !lines.some((l) => l.includes("more lines")),
      `expanded fold hint must be gone: ${lines.join(" | ")}`,
    );

    sendInput(component, "\u000f");
    lines = renderComponent(component, 100).map(stripAnsi);
    assert.ok(
      lines.some((l) => l.includes("more lines")),
      `second ctrl+o must collapse again: ${lines.join(" | ")}`,
    );
    assert.ok(
      !lines.some((l) => l.includes("line11")),
      `collapsed tail hidden again: ${lines.join(" | ")}`,
    );
  });
});
