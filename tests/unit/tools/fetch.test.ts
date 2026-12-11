import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type {
  FetchConfig,
  ModeProfile,
} from "../../../src/core/config-types.js";
import type { Capabilities } from "../../../src/core/ports/index.js";
import type {
  HtmlConverter,
  TruncateHeadFn,
} from "../../../src/core/webfetch/pipeline.js";
import {
  createFetchTool,
  unit as fetchUnit,
} from "../../../src/tools/fetch.js";
import { composeForTest, facts } from "../../testkits/compose.js";
import { callFor } from "../../testkits/context-runtime.js";
import { installFetchMock, restoreFetch } from "../../testkits/fetch.js";

const identity: HtmlConverter = (html) => html;

const keepAll: TruncateHeadFn = (content) => ({
  content,
  truncated: false,
  totalLines: 1,
  totalBytes: new TextEncoder().encode(content).length,
  outputLines: 1,
});

const DEFAULT_CONFIG: FetchConfig = {
  timeoutSeconds: 30,
  maxTimeoutSeconds: 300,
  maxResponseBytes: 5 * 1024 * 1024,
  maxRedirects: 10,
};

function deps(
  htmlConverter?: HtmlConverter,
  truncateHead?: TruncateHeadFn,
  fetchConfig?: FetchConfig,
): Partial<Capabilities> {
  return {
    htmlConverter,
    truncateHead,
    fetchConfig,
  } as unknown as Partial<Capabilities>;
}

function mockFetch(handler: (url: string) => Response): void {
  installFetchMock(handler);
}

function htmlResponse(body: string, contentType = "text/html"): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": contentType },
  });
}

const CALL = callFor("sess-fetch");

async function assertArgError(
  tool: ReturnType<typeof createFetchTool>,
  args: unknown,
  pattern: RegExp,
): Promise<void> {
  await assert.rejects(
    () => tool.execute(args, CALL),
    (error: unknown) => {
      assert.ok(error instanceof Error, "expected an Error instance");
      assert.match(error.message, pattern);
      return true;
    },
  );
}

afterEach(() => {
  restoreFetch();
});

const FETCH_TOOL_PROFILE: ModeProfile = {
  name: "test",
  agents: [],
  skills: [],
  hooks: [],
  tools: ["fetch"],
  commands: [],
};

describe("fetch unit registration gate", () => {
  it("skips the unit and reports htmlConverter when the host binds none", () => {
    const result = composeForTest(
      FETCH_TOOL_PROFILE,
      [fetchUnit],
      deps(undefined, keepAll, DEFAULT_CONFIG),
    );
    assert.deepEqual(result.tools, {});
    assert.deepEqual(result.report.skipped, [
      { name: "fetch", missing: ["htmlConverter"] },
    ]);
  });

  it("skips the unit and reports truncateHead without a head truncator", () => {
    const result = composeForTest(
      FETCH_TOOL_PROFILE,
      [fetchUnit],
      deps(identity, undefined, DEFAULT_CONFIG),
    );
    assert.deepEqual(result.tools, {});
    assert.deepEqual(result.report.skipped, [
      { name: "fetch", missing: ["truncateHead"] },
    ]);
  });

  it("skips the unit and reports fetchConfig when [runtime.fetch] is missing", () => {
    const result = composeForTest(
      FETCH_TOOL_PROFILE,
      [fetchUnit],
      deps(identity, keepAll),
    );
    assert.deepEqual(result.tools, {});
    assert.deepEqual(result.report.skipped, [
      { name: "fetch", missing: ["fetchConfig"] },
    ]);
  });

  it("contributes exactly one fetch tool once all ports are bound", () => {
    const result = composeForTest(
      FETCH_TOOL_PROFILE,
      [fetchUnit],
      deps(identity, keepAll, DEFAULT_CONFIG),
    );
    const tools = Object.values(result.tools);
    assert.equal(tools.length, 1);
    assert.equal(tools[0]?.name, "fetch");
    assert.deepEqual(tools[0]?.required, ["url"]);
    assert.deepEqual(result.report.selected, ["fetch"]);
  });

  it("never contributes an empty tool set for a selected unit", () => {
    const contributions = fetchUnit.create(
      deps(identity, keepAll, DEFAULT_CONFIG),
      facts(),
    );
    assert.equal(contributions.tools.length, 1);
  });
});

describe("fetch tool argument validation", () => {
  const customConfig: FetchConfig = {
    timeoutSeconds: 15,
    maxTimeoutSeconds: 120,
    maxResponseBytes: 1024,
    maxRedirects: 2,
  };
  const tool = createFetchTool(identity, keepAll, customConfig);

  it("reflects configured timeout and maxTimeout in tool schema description", () => {
    const timeoutArg = tool.args?.timeout as
      | { description?: string }
      | undefined;
    assert.equal(
      timeoutArg?.description,
      "请求超时时间（秒），默认 15，最大 120。",
    );
  });

  it("rejects non-object arguments", async () => {
    const message = /请提供包含 url 字符串参数的对象后重试。/;
    await assertArgError(tool, undefined, message);
    await assertArgError(tool, null, message);
    await assertArgError(tool, true, message);
    await assertArgError(tool, ["http://93.184.216.34/"], message);
    await assertArgError(tool, "http://93.184.216.34/", message);
    await assertArgError(tool, 42, message);
  });

  it("rejects a missing, non-string, or empty url", async () => {
    const message = /url 参数必须是非空字符串/;
    await assertArgError(tool, {}, message);
    await assertArgError(tool, { url: 42 }, message);
    await assertArgError(tool, { url: "" }, message);
  });

  it("rejects a non-positive or non-numeric timeout", async () => {
    const message = /timeout 参数必须是大于 0 的数字/;
    const valid = "http://93.184.216.34/";
    await assertArgError(tool, { url: valid, timeout: 0 }, message);
    await assertArgError(tool, { url: valid, timeout: -1 }, message);
    await assertArgError(tool, { url: valid, timeout: Number.NaN }, message);
    await assertArgError(
      tool,
      { url: valid, timeout: Number.POSITIVE_INFINITY },
      message,
    );
    await assertArgError(tool, { url: valid, timeout: "30" }, message);
  });

  it("rejects a timeout above the configured maxTimeoutSeconds ceiling", async () => {
    const message = /timeout 参数不能超过 120 秒/;
    const valid = "http://93.184.216.34/";
    await assertArgError(tool, { url: valid, timeout: 121 }, message);
    await assertArgError(tool, { url: valid, timeout: 1e9 }, message);
  });
});

describe("fetch tool execute", () => {
  it("converts an HTML page through the injected converter", async () => {
    mockFetch(() => htmlResponse("<h1>Hi</h1>", "text/html; charset=utf-8"));
    const tool = createFetchTool(
      (html) => `MD:${html}`,
      keepAll,
      DEFAULT_CONFIG,
    );

    const output = await tool.execute({ url: "http://93.184.216.34/" }, CALL);

    assert.equal(output.text, "MD:<h1>Hi</h1>");
  });

  it("returns plain text verbatim without converting", async () => {
    mockFetch(() => htmlResponse("plain text", "text/plain"));
    const tool = createFetchTool(
      () => {
        throw new Error("converter must not run for text/plain");
      },
      keepAll,
      DEFAULT_CONFIG,
    );

    const output = await tool.execute(
      { url: "http://93.184.216.34/note.txt", timeout: 5 },
      CALL,
    );

    assert.equal(output.text, "plain text");
  });

  it("renders a failed fetch as model-readable error text", async () => {
    mockFetch(() => new Response("not found", { status: 404 }));
    const tool = createFetchTool(identity, keepAll, DEFAULT_CONFIG);

    const output = await tool.execute(
      { url: "http://93.184.216.34/missing" },
      CALL,
    );

    assert.match(output.text, /status 404/);
  });

  it("forwards custom config limits (timeout, maxResponseBytes, maxRedirects)", async () => {
    mockFetch(() => htmlResponse("0123456789", "text/plain"));
    const smallLimitTool = createFetchTool(identity, keepAll, {
      timeoutSeconds: 0.02,
      maxTimeoutSeconds: 60,
      maxResponseBytes: 4,
      maxRedirects: 1,
    });

    const sizeOut = await smallLimitTool.execute(
      { url: "http://93.184.216.34/big" },
      CALL,
    );
    assert.match(sizeOut.text, /size limit/);

    mockFetch(
      () =>
        new Response("", {
          status: 302,
          headers: { location: "http://93.184.216.35/next" },
        }),
    );
    const noRedirectTool = createFetchTool(identity, keepAll, {
      timeoutSeconds: 10,
      maxTimeoutSeconds: 60,
      maxResponseBytes: 1024,
      maxRedirects: 0,
    });
    const redirectOut = await noRedirectTool.execute(
      { url: "http://93.184.216.34/redir" },
      CALL,
    );
    assert.match(redirectOut.text, /Too many redirects \(more than 0\)/);

    globalThis.fetch = ((
      _input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      })) as typeof fetch;
    const shortTimeoutTool = createFetchTool(identity, keepAll, {
      timeoutSeconds: 0.015,
      maxTimeoutSeconds: 60,
      maxResponseBytes: 1024,
      maxRedirects: 1,
    });
    const timeoutOut = await shortTimeoutTool.execute(
      { url: "http://93.184.216.34/slow" },
      CALL,
    );
    assert.match(timeoutOut.text, /timed out after 15ms/);
  });

  it("forwards the caller abort signal to the request", async () => {
    let captured: AbortSignal | undefined;
    globalThis.fetch = ((
      _input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) => {
      captured = init?.signal ?? undefined;
      return Promise.resolve(
        new Response(new TextEncoder().encode("ok"), {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      );
    }) as typeof fetch;

    const tool = createFetchTool(identity, keepAll, DEFAULT_CONFIG);
    const controller = new AbortController();
    controller.abort();

    const output = await tool.execute(
      { url: "http://93.184.216.34/" },
      callFor("sess-fetch", { signal: controller.signal }),
    );

    assert.equal(captured?.aborted, true);
    assert.equal(output.text, "ok");
  });
});
