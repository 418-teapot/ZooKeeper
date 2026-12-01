import {
  defineTool,
  type ToolCallContext,
  type ToolDefinition,
  type ToolResult,
} from "../core/unit.js";
import {
  fetchWebContent,
  type HtmlConverter,
  type TruncateHeadFn,
} from "../core/webfetch/pipeline.js";

const MAX_TIMEOUT_SECONDS = 300;

interface FetchToolInput {
  url: string;
  timeout?: number;
}

function argError(message: string): Error {
  return new Error(`fetch 工具参数错误：${message}`);
}

function validateFetchArgs(args: unknown): FetchToolInput {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw argError("请提供包含 url 字符串参数的对象后重试。");
  }

  const input = args as Record<string, unknown>;
  const url = input.url;
  if (typeof url !== "string" || url.length === 0) {
    throw argError("url 参数必须是非空字符串（http 或 https 地址）。");
  }

  const timeout = input.timeout;
  if (
    timeout !== undefined &&
    (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0)
  ) {
    throw argError("timeout 参数必须是大于 0 的数字（单位：秒）。");
  }
  if (timeout !== undefined && timeout > MAX_TIMEOUT_SECONDS) {
    throw argError(`timeout 参数不能超过 ${MAX_TIMEOUT_SECONDS} 秒。`);
  }

  return { url, ...(timeout !== undefined ? { timeout } : {}) };
}

/** Builds the fetch tool from the host HTML converter and truncator. */
export function createFetchTool(
  converter: HtmlConverter,
  truncate: TruncateHeadFn,
): ToolDefinition {
  return {
    description:
      "获取指定 URL 的内容并返回。HTML 页面会转换为 Markdown，纯文本、Markdown、JSON 和 XML 则按原格式返回。仅支持公网 http/https 地址，每次重定向都会重新进行安全校验，以防止 SSRF 攻击。返回内容最多包含 2000 行或 50KB，超出部分会被截断；截断时，完整内容会保存到临时文件，并在返回结果中附带文件路径。",
    args: {
      url: {
        type: "string",
        description: "要抓取的 http 或 https URL。",
      },
      timeout: {
        type: "number",
        description: "请求超时时间（秒），默认 30，最大 300。",
      },
    },
    required: ["url"],
    async execute(args, call: ToolCallContext): Promise<ToolResult> {
      const input = validateFetchArgs(args);
      const result = await fetchWebContent(input.url, {
        converter,
        truncate,
        ...(input.timeout !== undefined
          ? { timeoutMs: input.timeout * 1000 }
          : {}),
        signal: call.signal,
      });
      return { text: result.output };
    },
  };
}

/** Registry unit of the fetch tool and its host converters. */
export const unit = defineTool({
  name: "fetch",
  needs: ["htmlConverter", "truncateHead"],
  create(caps) {
    return createFetchTool(caps.htmlConverter, caps.truncateHead);
  },
});
