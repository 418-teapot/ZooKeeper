import { join } from "node:path";

/** Relative root where auto-debug cases reside under a workspace. */
export const CASE_ROOT = join(".zoo", "debug");

/** Directory name pattern of an auto-debug case folder. */
export const CASE_ID_PATTERN = /^CASE-(\d+)$/;
