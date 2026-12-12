import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

export interface MockToolSpec {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface MockRequestMessage {
  role: string;
  content: unknown;
  tool_calls?: Array<{
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
  }>;
  tool_call_id?: string;
}

export interface RecordedLlmRequest {
  index: number;
  model: string;
  messages: MockRequestMessage[];
  tools: MockToolSpec[];
  raw: Record<string, unknown>;
}

export interface MockToolCallSpec {
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type MockTurnReply =
  | {
      type: "text";
      text: string;
      usage?: { promptTokens?: number; completionTokens?: number };
    }
  | {
      type: "tool_calls";
      calls: MockToolCallSpec[];
      text?: string;
      usage?: { promptTokens?: number; completionTokens?: number };
    };

export type MockLlmResponder = (
  request: RecordedLlmRequest,
) => MockTurnReply | Promise<MockTurnReply>;

export interface MockLlmServer {
  readonly baseUrl: string;
  readonly requests: RecordedLlmRequest[];
  readonly titleRequests: RecordedLlmRequest[];
  setResponder(responder: MockLlmResponder): void;
  reset(): void;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function normalizeTools(rawTools: unknown): MockToolSpec[] {
  if (!Array.isArray(rawTools)) return [];
  const out: MockToolSpec[] = [];
  for (const item of rawTools) {
    if (!item || typeof item !== "object") continue;
    const entry = item as {
      type?: unknown;
      function?: {
        name?: unknown;
        description?: unknown;
        parameters?: unknown;
      };
    };
    const fn = entry.function;
    if (fn && typeof fn.name === "string") {
      out.push({
        name: fn.name,
        ...(typeof fn.description === "string"
          ? { description: fn.description }
          : {}),
        ...(fn.parameters && typeof fn.parameters === "object"
          ? { parameters: fn.parameters as Record<string, unknown> }
          : {}),
      });
    }
  }
  return out;
}

function writeSseChunk(res: ServerResponse, payload: unknown): void {
  const line = typeof payload === "string" ? payload : JSON.stringify(payload);
  res.write(`data: ${line}\n\n`);
}

function sendStreamingReply(
  res: ServerResponse,
  reply: MockTurnReply,
  callCounter: { next: number },
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const promptTokens = reply.usage?.promptTokens ?? 120;
  const completionTokens = reply.usage?.completionTokens ?? 24;
  const usage = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };

  if (reply.type === "text") {
    writeSseChunk(res, {
      choices: [{ delta: { content: reply.text }, finish_reason: null }],
    });
    writeSseChunk(res, {
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage,
    });
    writeSseChunk(res, "[DONE]");
    res.end();
    return;
  }

  if (reply.text) {
    writeSseChunk(res, {
      choices: [{ delta: { content: reply.text }, finish_reason: null }],
    });
  }

  const toolCalls = reply.calls.map((call, idx) => {
    const id = call.id ?? `call_mock_${++callCounter.next}`;
    return {
      index: idx,
      id,
      function: {
        name: call.name,
        arguments: JSON.stringify(call.arguments),
      },
    };
  });

  writeSseChunk(res, {
    choices: [{ delta: { tool_calls: toolCalls }, finish_reason: null }],
  });
  writeSseChunk(res, {
    choices: [{ delta: {}, finish_reason: "tool_calls" }],
    usage,
  });
  writeSseChunk(res, "[DONE]");
  res.end();
}

/** Starts a local OpenAI-compatible HTTP SSE server for OpenCode tests. */
export async function startMockLlmServer(): Promise<MockLlmServer> {
  const requests: RecordedLlmRequest[] = [];
  const titleRequests: RecordedLlmRequest[] = [];
  const callCounter = { next: 0 };
  let responder: MockLlmResponder = () => ({
    type: "text",
    text: "OK",
  });

  const server: Server = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }

    try {
      const text = await readBody(req);
      const raw = JSON.parse(text) as Record<string, unknown>;
      const model = typeof raw.model === "string" ? raw.model : "";
      const messages = Array.isArray(raw.messages)
        ? (raw.messages as MockRequestMessage[])
        : [];
      const tools = normalizeTools(raw.tools);

      if (model === "mock-title") {
        const entry: RecordedLlmRequest = {
          index: titleRequests.length,
          model,
          messages,
          tools,
          raw,
        };
        titleRequests.push(entry);
        sendStreamingReply(
          res,
          { type: "text", text: "Mock Title" },
          callCounter,
        );
        return;
      }

      const entry: RecordedLlmRequest = {
        index: requests.length,
        model,
        messages,
        tools,
        raw,
      };
      requests.push(entry);
      const reply = await responder(entry);
      sendStreamingReply(res, reply, callCounter);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: String(err) } }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock LLM HTTP server");
  }
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  return {
    baseUrl,
    requests,
    titleRequests,
    setResponder(next) {
      responder = next;
    },
    reset() {
      requests.length = 0;
      titleRequests.length = 0;
      callCounter.next = 0;
      responder = () => ({ type: "text", text: "OK" });
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
