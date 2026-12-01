import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { HtmlConverter } from "./pipeline.js";

/** Root directory used to resolve the converter path. */
export interface ConverterPathOptions {
  root?: string;
}

function repositoryRoot(): string {
  const moduleUrl = fileURLToPath(import.meta.url);
  let here: string;
  try {
    here = dirname(realpathSync(moduleUrl));
  } catch {
    here = dirname(moduleUrl);
  }
  return resolve(here, "../../..");
}

/** Converter module locations, resolved under the repository by default. */
export function htmlConverterCandidatePaths(
  options: ConverterPathOptions = {},
): string[] {
  const root = options.root ?? repositoryRoot();
  return [resolve(root, "tools/zweb/zweb.node")];
}

let _require: ReturnType<typeof createRequire> | undefined;

function nodeRequire(): ReturnType<typeof createRequire> {
  _require ??= createRequire(import.meta.url);
  return _require;
}

function loadCandidate(path: string): HtmlConverter | null {
  try {
    const mod = nodeRequire()(path);
    const fn = (mod as { htmlToMarkdown?: unknown }).htmlToMarkdown;
    if (typeof fn !== "function") return null;
    const convert = fn as (html: string) => string;
    return (html: string) => convert(html);
  } catch {
    return null;
  }
}

/** First candidate path that loads a converter, or null when none does. */
export function loadHtmlConverterFrom(paths: string[]): HtmlConverter | null {
  for (const path of paths) {
    if (!existsSync(path)) continue;
    const converter = loadCandidate(path);
    if (converter !== null) return converter;
  }
  return null;
}

/** Load the repository converter, or null when it is unavailable. */
export function loadHtmlConverter(): HtmlConverter | null {
  return loadHtmlConverterFrom(htmlConverterCandidatePaths());
}
