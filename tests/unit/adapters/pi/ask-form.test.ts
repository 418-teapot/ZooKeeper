import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createPiQuestionChannel,
  presentAskForm,
} from "../../../../src/adapters/pi/ask-form.js";
import type {
  AskDialogComponent,
  AskDialogOutcome,
} from "../../../../src/adapters/pi/tui/ask-dialog.js";
import { parseAskArgs } from "../../../../src/tools/ask.js";
import { fakeTheme, fakeTui, formHarness } from "../../../testkits/ask-form.js";

describe("ask tool — presentAskForm", () => {
  const two = parseAskArgs({
    questions: [
      { question: "One?", options: [{ label: "A1" }] },
      { question: "Two?", options: [{ label: "A2" }, { label: "B2" }] },
    ],
  });

  it("drives the real dialog through the fake ui.custom to a result", async () => {
    const form = formHarness();
    const running = presentAskForm({ questions: two, custom: form.custom });
    const component = form.component();
    assert.ok(component, "the dialog mounted");
    component.handleInput("\r");
    component.handleInput("\x1b[B");
    component.handleInput("\r");
    component.handleInput("\r");
    const results = await running;
    assert.deepEqual(results, [
      { status: "answered", answer: ["A1"], wasCustom: false },
      { status: "answered", answer: ["B2"], wasCustom: false },
    ]);
  });

  it("an already-aborted signal never opens the UI", async () => {
    const form = formHarness();
    const controller = new AbortController();
    controller.abort();
    const results = await presentAskForm({
      questions: two,
      custom: form.custom,
      signal: controller.signal,
    });
    assert.equal(form.component(), undefined);
    assert.deepEqual(
      results,
      two.map(() => ({ status: "unavailable", reason: "aborted" })),
    );
  });

  it("aborting mid-form keeps committed answers and aborts the rest", async () => {
    const form = formHarness();
    const controller = new AbortController();
    const running = presentAskForm({
      questions: two,
      custom: form.custom,
      signal: controller.signal,
    });
    form.component()?.handleInput("\r");
    controller.abort();
    assert.deepEqual(await running, [
      { status: "answered", answer: ["A1"], wasCustom: false },
      { status: "unavailable", reason: "aborted" },
    ]);
  });

  it("a host that closes the form without a result yields aborted", async () => {
    const form = formHarness();
    const running = presentAskForm({ questions: two, custom: form.custom });
    form.resolve(undefined);
    assert.deepEqual(await running, [
      { status: "unavailable", reason: "aborted" },
      { status: "unavailable", reason: "aborted" },
    ]);
  });

  it("aborts before the dialog mounts as soon as it does mount", async () => {
    const controller = new AbortController();
    let resolveCustom:
      | ((outcome: AskDialogOutcome | undefined) => void)
      | undefined;
    const custom = (factory: unknown, _options: unknown) =>
      new Promise<AskDialogOutcome | undefined>((resolve) => {
        resolveCustom = resolve;
        controller.abort();
        (
          factory as (
            tui: unknown,
            theme: unknown,
            kb: unknown,
            done: (outcome: AskDialogOutcome) => void,
          ) => AskDialogComponent
        )(fakeTui(), fakeTheme(), {}, (outcome) => resolveCustom?.(outcome));
      });
    const running = presentAskForm({
      questions: two,
      custom,
      signal: controller.signal,
    });
    const results = await running;
    assert.deepEqual(results, [
      { status: "unavailable", reason: "aborted" },
      { status: "unavailable", reason: "aborted" },
    ]);
  });

  it("a rejecting ui.custom yields aborted slots, never a throw", async () => {
    const exploding = () => Promise.reject(new Error("form torn down"));
    const results = await presentAskForm({ questions: two, custom: exploding });
    assert.deepEqual(results, [
      { status: "unavailable", reason: "aborted" },
      { status: "unavailable", reason: "aborted" },
    ]);
  });

  it("a ui.custom whose factory throws yields aborted slots", async () => {
    const custom = (_factory: unknown, _options: unknown) => {
      throw new Error("host has no custom ui");
    };
    const results = await presentAskForm({ questions: two, custom });
    assert.deepEqual(
      results,
      two.map(() => ({ status: "unavailable", reason: "aborted" })),
    );
  });

  it("passes the timeout budget into the dialog title", async () => {
    const form = formHarness();
    const running = presentAskForm({
      questions: two,
      custom: form.custom,
      timeoutSeconds: 42,
    });
    const lines = form.component()?.render(60) ?? [];
    assert.match(lines.join("\n"), /Ask \(42s\)/);
    form.component()?.handleInput("\x1b");
    const results = await running;
    assert.deepEqual(results, [
      { status: "declined" },
      { status: "unavailable", reason: "aborted" },
    ]);
  });
});

describe("ask tool — createPiQuestionChannel", () => {
  const one = parseAskArgs({
    questions: [{ question: "One?", options: [{ label: "A1" }] }],
  });

  it("offers no channel outside the interactive TUI", () => {
    assert.equal(createPiQuestionChannel({ mode: "print" }), undefined);
    assert.equal(createPiQuestionChannel({ mode: "tui", ui: {} }), undefined);
    assert.equal(createPiQuestionChannel(undefined), undefined);
  });

  it("asks through the context's own custom-component surface", async () => {
    const form = formHarness();
    const channel = createPiQuestionChannel({ mode: "tui", ui: form });
    assert.ok(channel, "an interactive context gets a channel");
    const running = channel.ask({
      questions: one,
      signal: new AbortController().signal,
    });
    form.component()?.handleInput("\r");
    assert.deepEqual(await running, [
      { status: "answered", answer: ["A1"], wasCustom: false },
    ]);
  });

  it("reports an already-aborted signal without opening the form", async () => {
    const form = formHarness();
    const channel = createPiQuestionChannel({ mode: "tui", ui: form });
    assert.ok(channel);
    const controller = new AbortController();
    controller.abort();
    const results = await channel.ask({
      questions: one,
      signal: controller.signal,
    });
    assert.deepEqual(results, [{ status: "unavailable", reason: "aborted" }]);
    assert.equal(form.component(), undefined, "the dialog never mounted");
  });
});
