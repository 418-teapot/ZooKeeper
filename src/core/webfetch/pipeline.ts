import { randomBytes } from "node:crypto";
import { readdir, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LookupFn, validateRemoteUrl } from "./ssrf.js";

/** Convert an HTML document to Markdown. */
export type HtmlConverter = (html: string) => string;

/** Truncated text plus the original size counts. */
export interface TruncationOutcome {
  content: string;
  truncated: boolean;
  totalLines: number;
  totalBytes: number;
  outputLines: number;
}

/** Truncate content for output and report what was omitted. */
export type TruncateHeadFn = (content: string) => TruncationOutcome;

/** Fetch limits and injected helpers; omitted limits use defaults. */
export interface FetchWebContentOptions {
  converter: HtmlConverter;
  truncate: TruncateHeadFn;
  timeoutMs?: number;
  signal?: AbortSignal;
  tmpDir?: string;
  maxBytes?: number;
  maxRedirects?: number;
  lookup?: LookupFn;
}

/** Fetched content; `output` may append a truncation notice. */
export interface FetchWebContentSuccess {
  ok: true;
  url: string;
  status: number;
  contentType: string;
  content: string;
  output: string;
  truncated: boolean;
  fullContentPath?: string;
}

/** Failure text plus an `output` ready for tool reply. */
export interface FetchWebContentFailure {
  ok: false;
  error: string;
  output: string;
}

/** Discriminated fetch outcome. */
export type FetchWebContentResult =
  | FetchWebContentSuccess
  | FetchWebContentFailure;

/** Fetch failure whose message is ready for tool output. */
export class FetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FetchError";
  }
}

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 10;
const DEFAULT_TIMEOUT_MS = 30_000;
const META_SNIFF_BYTES = 8192;
const BINARY_SNIFF_BYTES = 8192;
const TEMP_FILE_RETENTION_MS = 24 * 60 * 60 * 1000;
const TEMP_FILE_PREFIX = "zoo-fetch-";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const DESKTOP_CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

const REQUEST_HEADERS: Record<string, string> = {
  "User-Agent": DESKTOP_CHROME_UA,
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9," +
    "text/plain;q=0.8,application/json;q=0.8,*/*;q=0.7",
  "Accept-Language": "en-US,en;q=0.9",
};

function describeBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))}MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${bytes}B`;
}

function charsetFromContentType(contentType: string): string | null {
  const match = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType);
  const label = match?.[1]?.trim().toLowerCase();
  return label !== undefined && label.length > 0 ? label : null;
}

function sniffMetaCharset(body: Buffer): string | null {
  const head = body.subarray(0, META_SNIFF_BYTES).toString("latin1");
  const metaTags = head.match(/<meta\b[^>]*>/gi);
  if (metaTags === null) return null;

  for (const tag of metaTags) {
    const match = /charset\s*=\s*["']?\s*([a-z0-9._-]+)/i.exec(tag);
    if (match?.[1] !== undefined) return match[1].toLowerCase();
  }
  return null;
}

function decodeBody(
  body: Buffer,
  contentType: string,
  kind: "html" | "text",
): string {
  const declared = charsetFromContentType(contentType);
  const sniffed = kind === "html" ? sniffMetaCharset(body) : null;
  const label = declared ?? sniffed ?? "utf-8";
  try {
    return new TextDecoder(label).decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}

function hasNulByte(body: Buffer): boolean {
  const end = Math.min(body.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < end; i++) {
    if (body[i] === 0) return true;
  }
  return false;
}

/** Classify a media type as html, text, or binary. */
export function classifyContentType(
  contentType: string,
): "html" | "text" | "binary" {
  const mime = (contentType.split(";")[0] ?? "").trim().toLowerCase();

  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  if (mime === "application/json" || mime.endsWith("+json")) return "text";
  if (mime === "application/xml" || mime.endsWith("+xml")) return "text";
  if (mime.startsWith("text/")) return "text";
  if (mime === "") return "text";

  return "binary";
}

async function readBody(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new FetchError(
        `Response exceeds the ${describeBytes(maxBytes)} size limit.`,
      );
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new FetchError(
          `Response exceeds the ${describeBytes(maxBytes)} size limit.`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
}

async function sweepStaleFetchFiles(dir: string): Promise<void> {
  try {
    const entries = await readdir(dir);
    const cutoff = Date.now() - TEMP_FILE_RETENTION_MS;
    await Promise.all(
      entries.map(async (name) => {
        if (!name.startsWith(TEMP_FILE_PREFIX) || !name.endsWith(".md")) {
          return;
        }
        const path = join(dir, name);
        try {
          const info = await stat(path);
          if (info.mtimeMs < cutoff) await unlink(path);
        } catch {}
      }),
    );
  } catch {}
}

async function persistFullContent(
  content: string,
  dir: string,
): Promise<string> {
  await sweepStaleFetchFiles(dir);
  const filePath = join(
    dir,
    `${TEMP_FILE_PREFIX}${randomBytes(8).toString("hex")}.md`,
  );
  await writeFile(filePath, content, "utf-8");
  return filePath;
}

interface ResolvedOptions {
  converter: HtmlConverter;
  truncate: TruncateHeadFn;
  timeoutMs: number;
  signal?: AbortSignal;
  maxBytes: number;
  maxRedirects: number;
  lookup?: LookupFn;
}

interface RawResponse {
  status: number;
  contentType: string;
  body: Buffer;
  finalUrl: string;
}

interface RequestSignal {
  signal: AbortSignal;
  timedOut(): boolean;
  cleanup(): void;
}

function createRequestSignal(
  timeoutMs: number,
  external: AbortSignal | undefined,
): RequestSignal {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort(external?.reason);
  if (external !== undefined) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
    },
  };
}

async function requestWithRedirects(
  startUrl: URL,
  options: ResolvedOptions,
): Promise<RawResponse> {
  let current = startUrl;

  for (let hop = 0; hop <= options.maxRedirects; hop++) {
    const request = createRequestSignal(options.timeoutMs, options.signal);
    try {
      let response: Response;
      try {
        response = await fetch(current, {
          redirect: "manual",
          signal: request.signal,
          headers: REQUEST_HEADERS,
        });
      } catch (err) {
        throw request.timedOut()
          ? new FetchError(`Request timed out after ${options.timeoutMs}ms.`)
          : err;
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        if (!location) {
          throw new FetchError(
            `Redirect response (${response.status}) is missing a Location header.`,
          );
        }

        if (response.body) {
          await response.body.cancel().catch(() => {});
        }

        const target = new URL(location, current);
        current = await validateRemoteUrl(target.toString(), {
          lookup: options.lookup,
        });
        continue;
      }

      const contentType = response.headers.get("content-type") ?? "";
      let body: Buffer;
      try {
        body = await readBody(response, options.maxBytes);
      } catch (err) {
        throw request.timedOut()
          ? new FetchError(
              `Timed out after ${options.timeoutMs}ms while reading ` +
                "the response body.",
            )
          : err;
      }

      if (response.status < 200 || response.status >= 300) {
        throw new FetchError(
          `Request failed with status ${response.status} ${response.statusText}`.trim(),
        );
      }

      return {
        status: response.status,
        contentType,
        body,
        finalUrl: current.toString(),
      };
    } finally {
      request.cleanup();
    }
  }

  throw new FetchError(
    `Too many redirects (more than ${options.maxRedirects}).`,
  );
}

/** Never throws: failures return ok:false with a ready-made output. */
export async function fetchWebContent(
  rawUrl: string,
  options: FetchWebContentOptions,
): Promise<FetchWebContentResult> {
  const resolved: ResolvedOptions = {
    converter: options.converter,
    truncate: options.truncate,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal: options.signal,
    maxBytes: options.maxBytes ?? MAX_RESPONSE_BYTES,
    maxRedirects: options.maxRedirects ?? MAX_REDIRECTS,
    lookup: options.lookup,
  };
  const dir = options.tmpDir ?? tmpdir();

  try {
    const startUrl = await validateRemoteUrl(rawUrl, {
      lookup: resolved.lookup,
    });
    const response = await requestWithRedirects(startUrl, resolved);

    const header = response.contentType;
    let kind = classifyContentType(header);
    if (header.trim() === "" && hasNulByte(response.body)) {
      kind = "binary";
    }
    if (kind === "binary") {
      throw new FetchError(
        `Unsupported content type "${header || "unknown"}": ` +
          "only HTML, text, Markdown, JSON, and XML are supported.",
      );
    }

    const decoded = decodeBody(response.body, header, kind);
    const content = kind === "html" ? resolved.converter(decoded) : decoded;
    const truncation = resolved.truncate(content);

    if (!truncation.truncated) {
      return {
        ok: true,
        url: response.finalUrl,
        status: response.status,
        contentType: response.contentType,
        content,
        output: content,
        truncated: false,
      };
    }

    const fullContentPath = await persistFullContent(content, dir);
    const notice =
      `[Truncated: showing first ${truncation.outputLines} of ` +
      `${truncation.totalLines} lines (${describeBytes(truncation.totalBytes)} ` +
      `total). Full content saved to ${fullContentPath}. ` +
      "Use read/grep on that file to continue.]";

    return {
      ok: true,
      url: response.finalUrl,
      status: response.status,
      contentType: response.contentType,
      content,
      output: `${truncation.content}\n\n${notice}`,
      truncated: true,
      fullContentPath,
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error,
      output: `Error fetching ${rawUrl}: ${error}`,
    };
  }
}
