import type { HtmlConverter, TruncateHeadFn } from "../webfetch/pipeline.js";

/** HTML conversion and truncation used by the fetch tool. */
export interface FetchPort {
  htmlConverter: HtmlConverter;
  truncateHead: TruncateHeadFn;
}
