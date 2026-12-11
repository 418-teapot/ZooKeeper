import type { FetchConfig } from "../config-types.js";
import type { HtmlConverter, TruncateHeadFn } from "../webfetch/pipeline.js";

/** HTML conversion, truncation, and limits used by the fetch tool. */
export interface FetchPort {
  htmlConverter: HtmlConverter;
  truncateHead: TruncateHeadFn;
  fetchConfig: FetchConfig;
}
